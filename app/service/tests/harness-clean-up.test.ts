import { describe, expect, it } from "vitest";
import type { ModelEvent, ModelGateway } from "../src/models/gateway.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * The clean-up the harness does between tests (`useApp`): the truncate runs outside the app's statement timeout, and
 * starts only when what the previous test left running in the app is over. Each pair of tests below is one thing and
 * what it leaves behind; the second test of the pair finds out what the hook before it did. Order matters (tests of a
 * file run one after another, in the order written).
 */

let replyEnded = false;
/** Answers after a real pause: a reply still going when the test that asked for it has ended. */
const slow: ModelGateway = {
  async *stream(call): AsyncGenerator<ModelEvent> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 300);
      call.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(call.signal!.reason)), { once: true });
    });
    yield { type: "text", delta: "好的。" };
    replyEnded = true;
    yield { type: "finish", usage: null, truncated: false, toolCalls: [], assistant: [] };
  },
  async listModels() {
    return [];
  },
};

const POOL_MS = 1000;
const { app, db } = useApp({ env: { ...SITE_ENV, DB_STATEMENT_TIMEOUT_MS: String(POOL_MS) }, models: slow });

let lockReleased = false;

describe("the truncate between tests", () => {
  it("(setup) a test ends while a lock on a table still holds for longer than the app's statement timeout", async () => {
    const holder = await db.pool.connect();
    await holder.query("begin");
    await holder.query("lock table principals in access exclusive mode");
    // Let go on its own, after the pool's timeout, once this test has ended.
    setTimeout(() => {
      void holder.query("rollback").finally(() => {
        lockReleased = true;
        holder.release();
      });
    }, POOL_MS * 1.5).unref();
    expect(lockReleased).toBe(false);
  });

  it("waits for that lock under a limit of its own: the app's one-second statement timeout does not cut it off", async () => {
    // The hook before this test has run: it waited for the lock (it would have failed with 57014 under the pool's timeout).
    expect(lockReleased).toBe(true);
    expect((await db.query("select count(*)::int n from principals")).rows[0].n).toBe(0);
  });
});

describe("the truncate waits for the app's background work", () => {
  it("(setup) a test ends while the reply worker is still answering", async () => {
    replyEnded = false;
    const owner = await signUp(app, "asker");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短地回答。" });
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "你好", clientTxn: "idle1" })).status).toBe(201);
    // The worker's loop claims the reply on its own: it is queued or in the model's call (300 ms) when this test ends.
  });

  it("starts with the reply over, not truncated from under it", async () => {
    // The hook before this test waited for the reply to end (posted: its run `done`), then cleared the tables.
    expect(replyEnded).toBe(true);
    expect((await db.query("select count(*)::int n from agent_runs")).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int n from messages")).rows[0].n).toBe(0);
  });
});

/** Every trigger row of `errand_obligations`, with its tuple's `xmin`: an `alter table … disable/enable trigger` writes a new version. */
const obligationTriggers = async () =>
  (
    await db.query<{ name: string; enabled: string; xmin: string }>(
      "select tgname as name, tgenabled as enabled, xmin::text as xmin from pg_trigger where tgrelid = 'errand_obligations'::regclass and not tgisinternal order by tgname",
    )
  ).rows;
let triggersBefore: Awaited<ReturnType<typeof obligationTriggers>> = [];

describe("R2S D5: the clean-up removes report obligations only by their errand's cascade — it never sets the table's trigger aside", () => {
  it("(setup) a test ends leaving an errand that owes a final report — a row the trigger refuses a DELETE of its own", async () => {
    const a = await signUp(app, "d5owner");
    const seeded = await seedErrand(app, { a, state: "open" });
    await db.query("insert into errand_obligations (errand_id, side, kind, revision, upto_seq) values ($1, 'initiator', 'final', 0, 1)", [seeded.errand.id]);
    await expect(db.query("delete from errand_obligations where errand_id = $1", [seeded.errand.id])).rejects.toThrow(/a report obligation ends only by its report or a told refusal/);
    expect((await db.query("select count(*)::int n from errand_obligations")).rows[0].n).toBe(1);
    triggersBefore = await obligationTriggers();
    expect(triggersBefore.map((t) => t.name)).toContain("errand_owed_discharge");
  });

  it("starts with the obligation gone with its errand, and every trigger of the table untouched (the same tuple: never disabled and enabled)", async () => {
    expect((await db.query("select count(*)::int n from errand_obligations")).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int n from errands")).rows[0].n).toBe(0);
    const after = await obligationTriggers();
    expect(after).toEqual(triggersBefore);
    expect(after.every((t) => t.enabled === "O")).toBe(true);
  });
});
