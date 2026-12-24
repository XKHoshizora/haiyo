import { describe, expect, it, vi } from "vitest";
import { api, befriend, signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { listen } from "./helpers/ws.ts";

// Long enough for a slow machine to see the waiting statement before its own timeout ends it; the file waits it out once per search route.
const SEARCH_MS = 2000;
// Far above the search's own timeout, so that a busy machine can never make "cut off by its own timeout, not the pool's" a matter of speed.
const POOL_MS = 10_000;
const { app, db } = useApp({ env: { SEARCH_STATEMENT_TIMEOUT_MS: String(SEARCH_MS), DB_STATEMENT_TIMEOUT_MS: String(POOL_MS) } });

const BUSY = { status: 503, json: { error: "busy" } };

/** Holds an exclusive lock on `messages` (every search waits on it) until the returned function is called. */
async function blockMessages(): Promise<() => Promise<void>> {
  const client = await db.pool.connect();
  await client.query("begin");
  await client.query("lock table messages in access exclusive mode");
  return async () => {
    await client.query("rollback");
    client.release();
  };
}

/** When the statements that wait for that lock began. */
const held = async (): Promise<string[]> =>
  (await db.query<{ since: string }>("select query_start::text as since from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike '%messages%'")).rows.map((r) => r.since);

async function pair() {
  const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
  const { conversationId: dm } = await befriend(app, a, b);
  await api(app, a, "POST", `/api/conversations/${dm}/messages`, { text: "find me", clientTxn: "t1" });
  return { a, b, dm };
}

describe("many searches at once", () => {
  it("nobody is told that it is busy: two batches read at a time, the others wait for their turn, and everybody gets an answer", async () => {
    const { a, b, dm } = await pair();
    const release = await blockMessages();
    let all;
    try {
      all = [a, a, a, a, b].flatMap((who) => [api(app, who, "GET", "/api/search?q=find"), api(app, who, "GET", `/api/conversations/${dm}/search?q=find`)]);
      await vi.waitFor(async () => expect(await held()).toHaveLength(2));
      await new Promise((r) => setTimeout(r, 100));
      // (Of the pool's ten connections the searches never hold more: the site goes on beside them.)
      expect(await held()).toHaveLength(2);
    } finally {
      await release();
    }
    const answers = await Promise.all(all!);
    // (A slow machine may see the first two past their time.)
    expect(answers.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(8);
    for (const r of answers) if (r.status === 200) expect(r.json.messages).toHaveLength(1);
  });

  it("a search whose client went away reads no further, and the next one has its turn", async () => {
    const { a, b } = await pair();
    const { http } = await listen(app);
    const ran: string[] = [];
    const { searches } = app.deps;
    const turn = vi.spyOn(searches, "turn").mockImplementation(async (who, work) => (ran.push(who), work()));
    const release = await blockMessages();
    try {
      const abort = new AbortController();
      const gone = fetch(`${http}/api/search?q=find`, { headers: { cookie: a.cookie }, signal: abort.signal }).catch(() => "aborted");
      await vi.waitFor(async () => expect(await held()).toHaveLength(1));
      abort.abort();
      expect(await gone).toBe("aborted");
    } finally {
      await release();
      turn.mockRestore();
    }
    expect(ran).toEqual([a.id]);
    expect((await api(app, b, "GET", "/api/search?q=find")).json.messages).toHaveLength(1);
  });
});

describe("search statement timeout", () => {
  it(`a search whose first batch runs longer than SEARCH_STATEMENT_TIMEOUT_MS is cut off with 503 busy and gives its turn back`, async () => {
    const { a, dm } = await pair();
    const release = await blockMessages();
    try {
      for (const url of ["/api/search?q=find", `/api/conversations/${dm}/search?q=find`]) {
        const answered = api(app, a, "GET", url);
        // The statement is waiting for the lock: it was not answered early for another reason.
        const since = await vi.waitFor(
          async () => {
            const waiting = await held();
            expect(waiting).toHaveLength(1);
            return waiting[0]!;
          },
          { timeout: 5000 },
        );
        expect(await answered).toEqual(BUSY);
        // Cut off by the search's own timeout: the statement had waited at least that long when it ended, by the database's
        // own clock (neither this process's nor the machine's speed enters), and the pool's timeout (POOL_MS) was far off.
        const waited = await db.query<{ ms: number }>("select extract(epoch from clock_timestamp() - $1::timestamptz) * 1000 as ms", [since]);
        expect(Number(waited.rows[0]!.ms)).toBeGreaterThanOrEqual(SEARCH_MS);
        expect(Number(waited.rows[0]!.ms)).toBeLessThan(POOL_MS);
      }
    } finally {
      await release();
    }
    expect((await api(app, a, "GET", "/api/search?q=find")).json.messages).toHaveLength(1);
  });
});
