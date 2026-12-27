import { createHash } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { postAsAgent, type StepPost } from "../src/agents/conversation.ts";
import { createAgentPort, recoverRuns } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { ensureSocial, lockConversation } from "../src/conversations/store.ts";
import type { Db, Tx } from "../src/db.ts";
import { basisHash, type QueueClamp } from "../src/errands/basis.ts";
import { guardState } from "../src/errands/guard.ts";
import { endThread, postOpening, recordAccepted, withdraw, type PostDeps } from "../src/errands/opening.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn, readErrand, takeOwed } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import type { Owed, Side } from "../src/errands/types.ts";
import { exactTs, lockRoom } from "../src/memory/write.ts";
import { insertMessage } from "../src/messages/model.ts";
import { orderedPair } from "../src/social/pair.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { owedColumn, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { holdThen, someoneWaits } from "./helpers/locks.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands milestone 2, S0b (docs/design/2026-12-01-errands-m2-plan.md, the task table's row S0b; §0.1; ruling 3): the opening's post keeps
 * its lock order exactly when its lock functions move to `errands/basis.ts` — the oracle every later post (R2's step) is held to.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const config = (): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true },
});
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

// ---------- the lock-order oracle

/** One statement a recorded transaction sent: its text and its values. */
interface Sent {
  text: string;
  values: unknown[];
}

/** The markers a recorded transaction carries besides its statements: the post's clock read (`PostDeps.now`), and its commit. */
const CLOCK = "<clock>";
const COMMIT = "<commit>";

/**
 * `db`, each of whose transactions records every statement it sends (in order) as one entry of `into`, and — once `db.tx` has resolved,
 * that is after its COMMIT — `COMMIT` last (fix round 1, the review's minor finding: the oracle sees the commit and the clock too).
 */
function recording(into: Sent[][]): Db {
  return {
    get pool() {
      return db.pool;
    },
    query: ((...args: unknown[]) => (db.query as (...a: unknown[]) => unknown)(...args)) as Db["query"],
    close: () => db.close(),
    tx: <T>(fn: (t: Tx) => Promise<T>) => {
      let last: Sent[] | null = null;
      return db.tx((t) => {
        const sent: Sent[] = [];
        last = sent;
        into.push(sent);
        const proxy = new Proxy(t, {
          get(target, p) {
            if (p === "query") {
              return (q: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
                sent.push(typeof q === "string" ? { text: q, values: values ?? [] } : { text: q.text, values: q.values ?? values ?? [] });
                return (target.query as (...a: unknown[]) => unknown)(q, values);
              };
            }
            const v = Reflect.get(target, p, target) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        });
        return fn(proxy as Tx);
      }).then((out) => {
        (last as Sent[] | null)?.push({ text: COMMIT, values: [] });
        return out;
      });
    },
  };
}

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/** conversations/store.ts `lockConversationKeys`, flattened. */
const OWN_SHARED = /^select id from conversations where id = any\(\$1::uuid\[\]\) .*order by id for share$/;

/**
 * The locks a recorded transaction took, in the order it took them, named by role (`names`: id → A, B, X, Y, S, E): advisory locks (the
 * pair locks by their key, the memory locks by their name) and row locks, each statement once.
 */
function locksOf(sent: readonly Sent[], names: ReadonlyMap<string, string>, pairs: ReadonlyMap<number, string>): string[] {
  const name = (v: unknown): string => (Array.isArray(v) ? v.map(name).join(",") : typeof v === "string" ? (names.get(v) ?? v).toString() : String(v));
  const roles = (s: string): string => [...names].reduce((out, [id, n]) => out.split(id).join(n), s);
  const out: string[] = [];
  for (const { text, values } of sent) {
    const t = flat(text);
    if (/pg_advisory_xact_lock\(\$1::int\)/.test(t)) out.push(`advisory ${pairs.get(Number(values[0])) ?? "?"}`);
    else if (/pg_advisory_xact_lock\(hashtextextended/.test(t)) out.push(`advisory ${roles(String(values[0]))}`);
    else if (/^select id, type, title, creator_id, seq, closed_at from conversations where id = \$1 for no key update$/.test(t)) out.push(`row conversations ${name(values[0])}`);
    else if (OWN_SHARED.test(t)) out.push(`shared conversations ${name(values[0])}`);
    else if (/^select principal_id from agents where principal_id = any\(\$1::uuid\[\]\) order by principal_id for no key update$/.test(t)) out.push(`row agents ${name(values[0])}`);
    else if (/from agent_contacts where agent_id = \$1 and subject_id = any\(\$2::uuid\[\]\) order by subject_id for update$/.test(t)) out.push(`row agent_contacts ${name(values[0])} of ${name(values[1])}`);
    else if (/from errands e where e\.id = \$1 for no key update$/.test(t)) out.push(`row errands ${name(values[0])}`);
    else if (/\bfor (update|no key update|share|key share)\b/.test(t)) out.push(`other ${t.slice(0, 60)}`);
  }
  return out;
}

/** The roles of a seeded errand's ids, and the two pair locks' keys (`lockPairs`: `hashtext` of the ordered pair) named. */
async function rolesOf(s: SeededErrand, a: Actor, b: Actor, S: string | null): Promise<{ names: Map<string, string>; pairs: Map<number, string> }> {
  const names = new Map<string, string>([
    [a.id, "A"],
    [b.id, "B"],
    [s.x, "X"],
    [s.y, "Y"],
    [s.errand.id, "E"],
    [s.own, "own"],
  ]);
  if (S !== null) names.set(S, "S");
  const key = async (p: string, q: string) => (await db.query<{ k: number }>("select hashtext($1) as k", [orderedPair(p, q).join("")])).rows[0]!.k;
  const pairs = new Map<number, string>([
    [await key(a.id, b.id), "pair (A, B)"],
    [await key(s.x, s.y), "pair (X, Y)"],
  ]);
  return { names, pairs };
}

/** A cross-owner errand of A's X toward B's Y, held and due on the post's own clock (`at`), its acceptance's record written, S made (Y's row for X live). */
async function heldDue(tag: string, at = Date.now()): Promise<{ s: SeededErrand; a: Actor; b: Actor; S: string; at: number }> {
  const a = await signUp(app, `lo_a_${tag}`);
  const b = await signUp(app, `lo_b_${tag}`);
  const s = await seedErrand(app, { a, b, state: "drafting" });
  const S = await db.tx(async (t) => {
    const { conversationId } = await ensureSocial(t, s.x, s.y);
    await t.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved') on conflict do nothing", [s.y, s.x, a.id]);
    return conversationId;
  });
  // `hold_until` on the app's clock (as `acceptOpening` writes it, never PostgreSQL's `now()`), so DB-vs-app clock skew cannot make it `early` or `lost`.
  await db.query("update errands set notes_revision = 0, state = 'holding', opening_text = $2, hold_until = $3 where id = $1", [
    s.errand.id,
    "你好，我主人想约你主人周末吃饭。",
    new Date(at - 1000),
  ]);
  await db.tx((t) => recordAccepted(t, s.errand.id, new Date(at)));
  return { s, a, b, S, at };
}

/** The post's deps over `recording(into)`; its clock read is recorded (`CLOCK`) in the transaction under way. */
const postDeps = (into: Sent[][], at = Date.now()): PostDeps => ({
  db: recording(into),
  config: config(),
  log,
  now: () => {
    into.at(-1)?.push({ text: CLOCK, values: [] });
    return at;
  },
});

/**
 * The statements of the post's transaction from its first lock through the re-check of what the acceptance recorded (`guardState`, then
 * the record looked up): what `basis.ts` moves, as sent. Measured on the commit before the move (1fda8a6f) and pinned here: the move sends
 * the very same statements in the very same order.
 */
const POST_PREFIX_SHA = "e4d1e38a3af1c804";
/**
 * The lookup of the acceptance's record. Since 2026-12-23 the same one statement also answers whether a message the ask came from was
 * recalled (opening.ts `postOpening`): its text is held here, and put back to the measured one before the hash, so every statement before it
 * is still held to that commit's. And since 2026-12-23 `lockForPost` takes A's own conversation after the pair locks (below): that one
 * statement is left out of the hash, its place in the order held by the first test. And since the same day the rows of conversations,
 * Agents and errands are locked `for no key update` (conversations/store.ts `lockConversation`): put back to the measured words too.
 */
const RECHECK =
  "select exists (select 1 from errand_marks where key = $1) as accepted, exists (select 1 from errand_instructions i where i.errand_id = $2 and " +
  "exists (select 1 from messages gone where gone.conversation_id = i.own_conversation_id and gone.seq = any(i.call_seqs) and gone.removed_at is not null)) as recalled";
const RECHECK_MEASURED = "select 1 from errand_marks where key = $1";

describe("the opening's post: its lock order is the oracle (§0.1, ruling 3)", () => {
  test("pair locks → A's own conversation, shared, → S → both Agents → Y's contacts → the errand → A's room → X's room → X's hearsay, then the re-check, before any write", async () => {
    const { s, a, b, S, at } = await heldDue("post");
    const into: Sent[][] = [];
    expect(await postOpening(postDeps(into, at), s.errand.id)).toBe("posted");
    const post = into[0]!;
    const { names, pairs } = await rolesOf(s, a, b, S);
    const locks = locksOf(post, names, pairs);
    const pairOrder = [...pairs].sort((p, q) => p[0] - q[0]).map(([, n]) => `advisory ${n}`);
    const agents = [s.x, s.y].map((id) => names.get(id)).join(",");
    expect(locks.slice(0, 10)).toEqual([
      ...pairOrder,
      "shared conversations own",
      "row conversations S",
      `row agents ${agents}`,
      "row agent_contacts Y of X,A",
      "row errands E",
      "advisory memory-room:owner:A",
      "advisory memory-room:self:X",
      "advisory memory-hearsay:X",
    ]);
    // After the last memory lock: the re-check (the guard input read again, then the acceptance's record looked up) — and nothing written
    // before it.
    const lastLock = post.findIndex((x) => flat(x.text).includes("hashtextextended") && String(x.values[0]).startsWith("memory-hearsay:"));
    const recheck = post.findIndex((x) => flat(x.text) === RECHECK);
    expect(lastLock).toBeGreaterThan(0);
    expect(recheck).toBeGreaterThan(lastLock);
    expect(post.slice(0, recheck + 1).filter((x) => /^(insert|update|delete)\b/i.test(flat(x.text)))).toEqual([]);
    // The clock is read once, after the last lock and before the re-check; the commit comes after every statement.
    const clocks = post.flatMap((x, i) => (x.text === CLOCK ? [i] : []));
    expect(clocks).toHaveLength(1);
    expect(clocks[0]).toBeGreaterThan(lastLock);
    expect(clocks[0]).toBeLessThan(recheck);
    expect(post.findIndex((x) => x.text === COMMIT)).toBe(post.length - 1);
    const prefix = post
      .slice(0, recheck + 1)
      .filter((x) => x.text !== CLOCK && !OWN_SHARED.test(flat(x.text)))
      .map((x) => (flat(x.text) === RECHECK ? RECHECK_MEASURED : flat(x.text).replace(/ for no key update$/, " for update")));
    const sha = createHash("sha256").update(prefix.join("\n")).digest("hex").slice(0, 16);
    if (sha !== POST_PREFIX_SHA) console.log(`S0B post prefix ${sha}:\n${prefix.join("\n")}`);
    expect(sha).toBe(POST_PREFIX_SHA);
  });

  test("撤回 takes the post's first locks: pair locks → A's own conversation, shared, → S → both Agents → the errand", async () => {
    const { s, a, b, S } = await heldDue("withdraw");
    const into: Sent[][] = [];
    expect(await withdraw(postDeps(into), s.errand.id, a.id)).toBe("withdrawn");
    const { names, pairs } = await rolesOf(s, a, b, S);
    const pairOrder = [...pairs].sort((p, q) => p[0] - q[0]).map(([, n]) => `advisory ${n}`);
    expect(locksOf(into[0]!, names, pairs).slice(0, 6)).toEqual([
      ...pairOrder,
      "shared conversations own",
      "row conversations S",
      `row agents ${[s.x, s.y].map((id) => names.get(id)).join(",")}`,
      "row errands E",
    ]);
  });

  /** X's own run ending (the very run that wrote the opening), its locks as agents/store.ts `lockAgent` takes them: A's own conversation, then X. */
  const runEnding = (s: SeededErrand) =>
    holdThen(
      db,
      ["select 1 from conversations where id = $1 for no key update", [s.own]],
      ["select 1 from agents where principal_id = $1 for no key update", [s.x]],
    );

  // What is posted was asked in A's own conversation: whoever holds it (a recall there, a run's end) is waited for, before X's row is taken.
  test.each([
    ["the post", "posted", (s: SeededErrand, _a: Actor, at: number) => postOpening(postDeps([], at), s.errand.id)],
    ["撤回", "withdrawn", (s: SeededErrand, a: Actor, at: number) => withdraw(postDeps([], at), s.errand.id, a.id)],
  ] as const)("%s while a run of X's ends in A's own conversation: it waits for that conversation without X's row, and both commit", async (_name, outcome, act) => {
    const { s, a, at } = await heldDue(outcome);
    const ending = runEnding(s);
    await ending.locked;
    const acting = act(s, a, at);
    const both = Promise.allSettled([ending.done, acting]);
    await someoneWaits(db, ["%from conversations%for share%"]);
    ending.release();
    expect(await both).toEqual([
      { status: "fulfilled", value: undefined },
      { status: "fulfilled", value: outcome },
    ]);
  });

  // An ending makes nothing from what was said there. It writes the errand twice, and the second write checks the errand's keys again, that
  // conversation's among them: a check nobody's lock holds back.
  test("结束 while a run of X's ends in A's own conversation: it waits for nothing there, and both commit", async () => {
    const { s, a, at } = await heldDue("ended");
    expect(await postOpening(postDeps([], at), s.errand.id)).toBe("posted");
    const ending = runEnding(s);
    await ending.locked;
    try {
      expect(await endThread(postDeps([], at), s.errand.id, a.id)).toBe("ended");
    } finally {
      ending.release();
    }
    await ending.done;
  });
});

// Queue and admission use the same configured turn cap.

/** The configuration with `turnsPerSide` 20 (its top: I3's value), and anything else `over` says. */
const twenty = (over: Partial<Config["errands"]> = {}): Config => ({ ...config(), errands: { ...config().errands, turnsPerSide: 20, ...over } });
/** The queue's clamp lifted, with the cap named (a lifted queue always names it: fix round 1, finding 7). */
const LIFT20: QueueClamp = { turnsPerSide: 20 };
// (Y's answer for another owner meets its asker's numbers at admission, B6a: admitted here.)
const errandsDeps: ErrandsDeps = { ...errandsNotBuilt, askerAdmissible: async () => "ok" };

/** Every run pushed to anyone (`pushRun`, `pushRunToOwner`, `pushRetry`): its id and the status it was told with. */
type Told = Array<{ id: string; status: string }>;

/** The real port and worker on `c`, with `built` (the object itself: a test may change it while a run is under way). */
function rig(c: Config = twenty(), gateway: ScriptedGateway = scriptedGateway(), told: Told = []) {
  const { blobs, conversations, reads } = app.deps;
  const realtime = new Proxy(app.realtime, {
    get(target, p) {
      const v = Reflect.get(target, p, target) as unknown;
      if (p === "pushRun" || p === "pushRunToOwner" || p === "pushRetry") {
        return (conversationId: string, run: { id: string; status: string }) => {
          told.push({ id: run.id, status: run.status });
          return (v as (...a: unknown[]) => unknown).call(target, conversationId, run);
        };
      }
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  const port = createAgentPort({ db, config: c, blobs, realtime, conversations, reads, log, errands: errandsDeps });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
  return { worker, gateway, config: c, port, told };
}

const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return (await insertMessage(t, s, who, "text", { text }, txn)).seq;
  });

/**
 * A cross-owner thread of A's X with B's Y, `open`: X's opening in S (turn 1 of X's side); with `answered` Y's answer too (turn 1 of Y's
 * side), and X next. A thread with another message has X’s
 * second message (X's turn 2), Y next. Nothing owed, no run.
 */
async function thread(tag: string, o: { answered?: boolean; stepped?: boolean } = {}): Promise<SeededErrand & { s: string }> {
  const a = await signUp(app, `cl_a_${tag}`);
  const b = await signUp(app, `cl_b_${tag}`);
  const seeded = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = seeded.s!;
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[seeded.x, seeded.y]]);
  await say(s, seeded.x, "你好，我替主人来问问周末的安排。", `errand:${seeded.errand.id}:opening`);
  let turns: [number, number, number, Side] = [1, 0, 1, "target"];
  if (o.answered || o.stepped) {
    await say(s, seeded.y, "周六可以。", `y-${tag}`);
    turns = [1, 1, 2, "initiator"];
  }
  if (o.stepped) {
    await say(s, seeded.x, "那周六中午？", `x-${tag}`);
    turns = [2, 1, 3, "target"];
  }
  await db.query("update errands set initiator_turns = $2, target_turns = $3, thread_seq = $4, next_side = $5 where id = $1", [seeded.errand.id, ...turns]);
  return { ...seeded, s };
}

const queue = (errandId: string, side: Side, what: Owed, clamp: QueueClamp = {}) => db.tx((t) => queueTurn(t, errandId, side, what, clamp));
const runsOf = async (errandId: string) =>
  (
    await db.query<{ id: string; status: string; error: string | null; errand_step: string; errand_report: string | null; errand_turn: number | null }>(
      "select id, status, error, errand_step, errand_report, errand_turn from agent_runs where errand_id = $1 order by created_at, id",
      [errandId],
    )
  ).rows;
const owedOf = async (errandId: string) =>
  (await db.query<{ initiator_owed: string | null; target_owed: string | null }>(`select ${owedColumn("initiator")}, ${owedColumn("target")} from errands where id = $1`, [errandId])).rows[0]!;
const textsOf = async (s: string, sender: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by seq", [s, sender])).rows.map((r) => r.text);
const sweepDeps = () => ({ db, config: twenty(), log, post: async () => {}, notesPass: () => {} });

describe("the configured turn limit", () => {
  test("QUEUE: X's turn 2 (a step) and Y's turn 2 (an answer) are never queued — owed, not dropped; each is queued at turn 2", async () => {
    const step = await thread("q-step", { answered: true });
    expect(await queue(step.errand.id, "initiator", "step")).toBe("deferred");
    expect(await owedOf(step.errand.id)).toEqual({ initiator_owed: "step", target_owed: null });
    expect(await runsOf(step.errand.id)).toEqual([]);
    // The owed step taken by `takeOwed` alone (a run's end, the sweep): not queued either.
    expect(await db.tx((t) => takeOwed(t, { agentId: step.x, conversationId: step.s }, { turnsPerSide: 1 }))).toBeNull();
    const lifted = await db.tx((t) => takeOwed(t, { agentId: step.x, conversationId: step.s }, LIFT20));
    expect(lifted?.errand.step).toBe("step");
    expect((await runsOf(step.errand.id)).map((r) => [r.errand_step, r.errand_turn, r.status])).toEqual([["step", 2, "queued"]]);

    const answer = await thread("q-answer", { stepped: true });
    expect(await queue(answer.errand.id, "target", "answer")).toBe("deferred");
    expect(await owedOf(answer.errand.id)).toEqual({ initiator_owed: null, target_owed: "answer" });
    expect(await runsOf(answer.errand.id)).toEqual([]);
    const q = await queue(answer.errand.id, "target", "answer", LIFT20);
    expect(q === "deferred" ? null : q.errand.step).toBe("answer");
    expect((await runsOf(answer.errand.id)).map((r) => [r.errand_step, r.errand_turn])).toEqual([["answer", 2]]);
  });

  // (Fix round 2, item A: such a ticket is now ended at the claim, before it is started — the worker claims nothing.)
  test("a second answer within the configured limit is dispatched", async () => {
    const l = await thread("d-lifted", { stepped: true });
    await queue(l.errand.id, "target", "answer", LIFT20);
    const lifted = rig();
    lifted.gateway.reply("周六中午好。");
    expect(await lifted.worker.runOnce()).toBe(true);
    expect(await textsOf(l.s, l.y)).toEqual(["周六可以。", "周六中午好。"]);
    expect((await readErrand(db, l.errand.id))!.targetTurns).toBe(2);
  });

  /**
   * X's turn-2 step, queued (lifted) and then admitted as `admittedSql` admits it — `running`, the thread position it read recorded — and its
   * text handed to the post (`postAsAgent`, the port's post) and, with `checked`, its checks (R2's `StepPost`). (The post
   * is driven directly, as a run admitted before the clamp held would reach it; R2's own tests drive a lifted step through the worker.)
   */
  async function postStep(tag: string, o: { checked?: boolean } = {}) {
    const t = await thread(tag, { answered: true });
    const q = await queue(t.errand.id, "initiator", "step", LIFT20);
    if (q === "deferred") throw new Error("postStep: deferred");
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 2 where id = $1", [q.run.id]);
    // (R2: a lifted step posts only with its checks — `StepPost`, the basis its input was read in, written as the run's `errand_basis` at
    // its admission, and the verdict of its checks on the text posted. `checked`: the run admitted so and its checks handed in.)
    let step: StepPost | undefined;
    if (o.checked) {
      const revision = (await readErrand(db, t.errand.id))!.revision;
      const basis = basisHash(await guardState(db, t.errand.id, revision));
      await db.query("update agent_runs set errand_basis = $2 where id = $1", [q.run.id, basis]);
      step = { basis, revision, text: "那周六中午？", verdict: "clean" };
    }
    const posted = await db.tx((tx) =>
      postAsAgent(tx, t.x, t.s, q.run.id, { text: "那周六中午？", reasoning: "", stopped: false, truncated: false }, "k7f2ab", twenty(), "reply", t.errand.id, step),
    );
    return { t, runId: q.run.id, posted };
  }

  test("a second step needs a checked basis before it can post", async () => {
    // A post handed no checks (no `StepPost`): nothing posted, the turn not claimed, the run marked errand_ended.
    const u = await postStep("p-unchecked");
    expect(u.posted).toEqual({ refused: "errand_ended" });
    expect(await textsOf(u.t.s, u.t.x)).toEqual(["你好，我替主人来问问周末的安排。"]);
    const ue = (await readErrand(db, u.t.errand.id))!;
    expect([ue.state, ue.initiatorTurns, ue.threadSeq, ue.nextSide]).toEqual(["open", 1, 2, "initiator"]);
    expect((await db.query("select status, interrupted from agent_runs where id = $1", [u.runId])).rows[0]).toEqual({ status: "running", interrupted: "errand_ended" });

    // Lifted with its checks (the admitted basis, a clean verdict on the text posted): it posts and claims turn 2.
    const l = await postStep("p-lifted", { checked: true });
    expect(l.posted !== null && "message" in l.posted).toBe(true);
    expect(await textsOf(l.t.s, l.t.x)).toEqual(["你好，我替主人来问问周末的安排。", "那周六中午？"]);
    const le = (await readErrand(db, l.t.errand.id))!;
    expect([le.state, le.initiatorTurns, le.nextSide]).toEqual(["open", 2, "target"]);
  });

  test("the sweep recovers a lost second step", async () => {
    const lifted = await thread("s-lifted", { answered: true });
    await sweep(sweepDeps());
    expect((await runsOf(lifted.errand.id)).map((r) => [r.errand_step, r.errand_turn, r.status])).toEqual([["step", 2, "queued"]]);
    expect((await readErrand(db, lifted.errand.id))!.state).toBe("open");
  });

  /**
   * Fix round 1, finding 1: a turn the clamp holds back never costs the side a report it owes — owed beside it (replacing nothing), and
   * never ranked above it, so the report is queued.
   */
  test("QUEUE: a held-back step replaces no report owed and hides none — the report is queued, the step stays owed", async () => {
    const late = await thread("k-late", { answered: true });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'late', 0)", [late.errand.id]);
    const q = await queue(late.errand.id, "initiator", "step");
    expect(q === "deferred" ? q : q.errand.step).toBe("late");
    expect((await runsOf(late.errand.id)).map((r) => [r.errand_step, r.errand_report, r.status])).toEqual([["report", "late", "queued"]]);
    expect((await db.query("select kind from errand_owed where errand_id = $1 order by kind", [late.errand.id])).rows).toEqual([{ kind: "late" }, { kind: "step" }]);

    const both = await thread("k-both", { answered: true });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'step', 0), ($1, 'initiator', 'final', 0)", [both.errand.id]);
    const taken = await db.tx((t) => takeOwed(t, { agentId: both.x, conversationId: both.s }, { turnsPerSide: 1 }));
    expect(taken?.errand.step).toBe("final");
    expect((await runsOf(both.errand.id)).map((r) => [r.errand_step, r.errand_report])).toEqual([["report", "final"]]);
  });

  /** Fix round 1, finding 7: a lifted queue names its cap — 20 here, held exactly; a lift without one is capped at 1. */
  test("QUEUE with turnsPerSide 20 named: X's turn 20 is queued, turn 21 never; a lift naming no cap queues nothing past turn 1", async () => {
    const at = async (tag: string, turns: number) => {
      const t = await thread(tag, { answered: true });
      await db.query("update errands set initiator_turns = $2, target_turns = $2 where id = $1", [t.errand.id, turns]);
      return t;
    };
    const t19 = await at("c-19", 19);
    const q = await db.tx((t) => queueTurn(t, t19.errand.id, "initiator", "step", LIFT20));
    expect(q === "deferred" ? q : q.errand.step).toBe("step");
    expect((await runsOf(t19.errand.id)).map((r) => [r.errand_step, r.errand_turn])).toEqual([["step", 20]]);
    const t20 = await at("c-20", 20);
    expect(await db.tx((t) => queueTurn(t, t20.errand.id, "initiator", "step", LIFT20))).toBe("deferred");
    const bare = await thread("c-bare", { answered: true });
    expect(await db.tx((t) => queueTurn(t, bare.errand.id, "initiator", "step", {} as unknown as QueueClamp))).toBe("deferred");
    expect(await runsOf(bare.errand.id)).toEqual([]);
  });
});

describe("the post re-reads crossOwner and the thread's lifetime (C2 of round 1)", () => {
  test("ERRANDS.crossOwner switched off while Y wrote → nothing posted, the errand ended unavailable (switch)", async () => {
    const r = rig();
    const t = await thread("c-off");
    await queue(t.errand.id, "target", "answer");
    const held = r.gateway.hang();
    const running = r.worker.runOnce();
    await held.reached;
    (r.config as { errands: Config["errands"] }).errands = { ...r.config.errands, crossOwner: false };
    held.release("周六可以。");
    await running;
    expect(await textsOf(t.s, t.y)).toEqual([]);
    const e = (await readErrand(db, t.errand.id))!;
    expect([e.state, e.endReason, e.endCause, e.targetTurns]).toEqual(["ended", "unavailable", "switch", 0]);
  });

  test("the thread past opened_at + lifetimeHours at the post → nothing posted, the errand ended expired", async () => {
    const r = rig();
    const t = await thread("h-72");
    await queue(t.errand.id, "target", "answer");
    const held = r.gateway.hang();
    const running = r.worker.runOnce();
    await held.reached;
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [t.errand.id]);
    held.release("周六可以。");
    await running;
    expect(await textsOf(t.s, t.y)).toEqual([]);
    const e = (await readErrand(db, t.errand.id))!;
    expect([e.state, e.fuse, e.targetTurns]).toEqual(["done", "hours", 0]);
  });

  /**
   * Fix round 1, finding 6: the lifetime is read after the post's last lock. Y's answer was shown one of B's notes, so its post waits for
   * B's notes room (`shownNoteChanged`); the thread's lifetime passes during that wait (the clock moved on while the room is held) → the
   * answer is not posted, the errand ends `expired`.
   */
  test("the lifetime passing while Y's post waits for B's notes room → nothing posted, the errand ended expired", async () => {
    const t = await thread("h-wait");
    const b = (await readErrand(db, t.errand.id))!.targetOwnerId;
    const note = (
      await db.query<{ id: string; v: string }>(`insert into owner_notes (owner_id, text, vault) values ($1, '周末有空', false) returning id, ${exactTs("updated_at")} as v`, [b])
    ).rows[0]!;
    const q = await queue(t.errand.id, "target", "answer");
    if (q === "deferred") throw new Error("deferred");
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 1, shown_notes = $2::jsonb where id = $1", [
      q.run.id,
      JSON.stringify([{ kind: "owner", id: note.id, version: note.v }]),
    ]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const holder = db.tx(async (tx) => {
      await lockRoom(tx, { kind: "owner", ownerId: b });
      held();
      await gate;
    });
    await holding;
    const c = twenty();
    const posting = db.tx((tx) => postAsAgent(tx, t.y, t.s, q.run.id, { text: "周六可以。", reasoning: "", stopped: false, truncated: false }, "k7f2ab", c, "reply", t.errand.id));
    // The post is waiting on the room (its advisory lock not granted).
    for (let i = 0; i < 100; i++) {
      // (One of this database's own sessions: other test files' databases share the server.)
      const w = await db.query("select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and not l.granted and a.datname = current_database()");
      if ((w.rowCount ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const later = Date.now() + (c.errands.lifetimeHours + 1) * 3_600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      release();
      await holder;
      expect(await posting).toMatchObject({ refused: "errand_ended" });
    } finally {
      clock.mockRestore();
    }
    expect(await textsOf(t.s, t.y)).toEqual([]);
    const e = (await readErrand(db, t.errand.id))!;
    expect([e.state, e.fuse, e.targetTurns]).toEqual(["done", "hours", 0]);
  });
});

// ---------- fix round 2

const runRow = async (id: string) =>
  (await db.query<{ status: string; error: string | null; started: boolean }>("select status, error, started_at is not null as started from agent_runs where id = $1", [id])).rows[0];

describe("fix round 2, item A: a ticket the clamp forbids is never started (turnsPerSide 20)", () => {
  /** X's turn-2 step queued as it was before the clamp existed (the queue lifted): the legacy ticket. */
  async function legacy(tag: string) {
    const t = await thread(tag, { answered: true });
    const q = await queue(t.errand.id, "initiator", "step", LIFT20);
    if (q === "deferred") throw new Error("legacy: deferred");
    return { t, runId: q.run.id };
  }

  test("CLAIM: the legacy turn-2 step is not claimed — no started_at, never told running, ended cancelled/access_ended, the step owed again", async () => {
    const { t, runId } = await legacy("a-legacy");
    const r = rig(twenty({ turnsPerSide: 1 }));
    expect(await r.worker.runOnce()).toBe(false);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await runRow(runId)).toEqual({ status: "cancelled", error: "access_ended", started: false });
    expect(r.told.filter((x) => x.id === runId).map((x) => x.status)).not.toContain("running");
    expect(await textsOf(t.s, t.x)).toEqual(["你好，我替主人来问问周末的安排。"]);
    const e = (await readErrand(db, t.errand.id))!;
    expect([e.state, e.initiatorTurns, e.nextSide]).toEqual(["open", 1, "initiator"]);
    // The plan's outcome for an over-cap step (as at its begin): its end owes it again, and it stays owed (never queued).
    expect(await owedOf(t.errand.id)).toEqual({ initiator_owed: "step", target_owed: null });
    expect((await runsOf(t.errand.id)).map((x) => x.status)).toEqual(["cancelled"]);
  });

  test("the same ticket is claimed and started (the clamp alone refuses it)", async () => {
    const { runId } = await legacy("a-lifted");
    const r = rig();
    expect((await r.port.claimNext())?.id).toBe(runId);
    expect(await runRow(runId)).toMatchObject({ status: "running", started: true });
  });

  test("RECOVERY at start-up ends a legacy ticket the same way, whatever the errands switch", async () => {
    const { t, runId } = await legacy("a-start");
    await recoverRuns(db, twenty({ enabled: false, turnsPerSide: 1 }), log, undefined);
    expect(await runRow(runId)).toEqual({ status: "cancelled", error: "access_ended", started: false });
    expect(await owedOf(t.errand.id)).toEqual({ initiator_owed: "step", target_owed: null });
  });
});

/**
 * Fix round 2, item B: the answer's post decides the thread's lifetime (its clock read after its last lock, B's notes room) before a
 * changed note. Milestone 1's outcomes of the same case (expired → `expired`; live → `notes_changed`) are pinned in
 * errands-m2-s0b-m1.test.ts, which runs on the commit before S0b too.
 */
describe("fix round 2, item B: the answer's post — an expired thread ends expired whatever else changed", () => {
  test("expired AND a shown note changed → the post settles the thread at its hours fuse", async () => {
    const t = await thread("b-post-exp");
    const b = (await readErrand(db, t.errand.id))!.targetOwnerId;
    const note = (
      await db.query<{ id: string; v: string }>(`insert into owner_notes (owner_id, text, vault) values ($1, '周末有空', false) returning id, ${exactTs("updated_at")} as v`, [b])
    ).rows[0]!;
    const q = await queue(t.errand.id, "target", "answer");
    if (q === "deferred") throw new Error("deferred");
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 1, shown_notes = $2::jsonb where id = $1", [
      q.run.id,
      JSON.stringify([{ kind: "owner", id: note.id, version: note.v }]),
    ]);
    await db.query("update owner_notes set vault = true where id = $1", [note.id]);
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [t.errand.id]);
    const posted = await db.tx((tx) =>
      postAsAgent(tx, t.y, t.s, q.run.id, { text: "周六可以。", reasoning: "", stopped: false, truncated: false }, "k7f2ab", twenty(), "reply", t.errand.id),
    );
    expect(posted).toMatchObject({ refused: "errand_ended" });
    expect((await db.query("select interrupted from agent_runs where id = $1", [q.run.id])).rows[0]).toEqual({ interrupted: "errand_ended" });
    expect(await textsOf(t.s, t.y)).toEqual([]);
    const e = (await readErrand(db, t.errand.id))!;
    expect([e.state, e.fuse, e.targetTurns]).toEqual(["done", "hours", 0]);
  });
});

describe("fix round 2, item C: run end and recovery queue under the same override as the direct queue", () => {
  /** X's turn-2 step queued under the lift and then running, marked as refused at its post (`errand_ended`): its end owes it again. */
  async function runningStep(tag: string) {
    const t = await thread(tag, { answered: true });
    const q = await queue(t.errand.id, "initiator", "step", LIFT20);
    if (q === "deferred") throw new Error("deferred");
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 2, interrupted = 'errand_ended' where id = $1", [q.run.id]);
    return { t, runId: q.run.id };
  }
  const stepsOf = async (errandId: string) => (await runsOf(errandId)).map((r) => [r.errand_step, r.errand_turn, r.status]);

  test("RECOVERY with turnsPerSide 20: the lost turn is queued again at turn 2", async () => {
    const l = await runningStep("c-rec-lifted");
    await recoverRuns(db, twenty(), log, () => new Date());
    expect(await stepsOf(l.t.errand.id)).toEqual([
      ["step", 2, "cancelled"],
      ["step", 2, "queued"],
    ]);
  });

  test("RELEASE (the port's recovery) with turnsPerSide 20: the lost turn is queued again", async () => {
    const l = await runningStep("c-rel-lifted");
    expect(await rig().port.releaseRun(l.runId)).toBe(true);
    expect(await stepsOf(l.t.errand.id)).toEqual([
      ["step", 2, "cancelled"],
      ["step", 2, "queued"],
    ]);
  });

  test("RUN END through the port (finish) with turnsPerSide 20: the step whose model call fails is queued again at turn 2", async () => {
    // (R2 gives a lifted step its plan (D5): it makes its one model call. That call fails here (scripted), and the run's end owes the
    // turn again — under the port's override a queued turn 2, as the direct queue would queue it.)
    const f = await thread("c-end", { answered: true });
    await queue(f.errand.id, "initiator", "step", LIFT20);
    const r = rig();
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(1);
    expect(await stepsOf(f.errand.id)).toEqual([
      ["step", 2, "failed"],
      ["step", 2, "queued"],
    ]);
  });
});
