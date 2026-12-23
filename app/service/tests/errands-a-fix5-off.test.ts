import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db, Tx } from "../src/db.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, fix round 5, item 4 (the review of block 4, finding 1): with `ERRANDS.enabled` false, A13b adds nothing — an owner's
 * Agent's request is not in the owner's `mine`, the owner cannot withdraw it, and `GET /api/agent-contacts` and the withdrawal answer after
 * exactly the statements they ran at `4b413814` (pinned here word for word, whitespace aside).
 */
// (Integration part 3, item 4: errands are on by default now; this file's world — ERRANDS.enabled false — is set explicitly.)
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: false }) }, agentWorker: false, config: SOCIAL_ON });

/** `contactsOf`'s `mine` statement at 4b413814. */
const MINE_4B413814 = `select c.agent_id, case when c.state = 'requested' and c.until <= now() then 'ended' else c.state end as state,
            case when c.state = 'requested' and c.until <= now() then 'expired' else c.end_reason end as end_reason,
            (select sp.conversation_id from social_pairs sp where sp.a_id = least(c.subject_id, c.agent_id) and sp.b_id = greatest(c.subject_id, c.agent_id)) as conversation_id,
            c.since, c.until
       from agent_contacts c join agents a on a.principal_id = c.agent_id and a.deleted_at is null
      where c.subject_id = $1 and c.person_id = $1
      order by c.since desc, c.agent_id`;
/** `removeContact`'s first statement at 4b413814. */
const PRE_4B413814 = `select (a.owner_id = $3) as by_owner,
            exists (select 1 from agent_contacts c where c.agent_id = a.id and c.subject_id = $2 and c.state in ('live', 'requested')) as has_row
       from principals a where a.id = $1 and a.kind = 'agent'`;
const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();

let a: Actor;
let b: Actor;
let x: string;
let y: string;
/** Every statement the app's database ran (inside its transactions too), as normalised text. */
let seen: string[] = [];
let original: { db: Db; query: Db["query"]; tx: Db["tx"] } | null = null;
beforeEach(async () => {
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  await befriend(app, a, b);
  x = (await mustCreateAgent(app, a)).id as string;
  y = (await mustCreateAgent(app, b)).id as string;
  await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, until) values ($1, $2, $3, 'requested', now() + interval '7 days')", [y, x, a.id]);
});
afterEach(() => {
  restore();
});
function restore(): void {
  if (original === null) return;
  original.db.query = original.query;
  original.db.tx = original.tx;
  original = null;
}
function record(): void {
  seen = [];
  const d = app.deps.db;
  const o = { db: d, query: d.query, tx: d.tx };
  original = o;
  const spy = <Q extends { query: Db["query"] }>(q: Q): Db["query"] => ((text: string, params?: unknown[]) => (seen.push(norm(text)), q.query(text, params))) as Db["query"];
  d.query = spy({ query: o.query.bind(d) });
  d.tx = (<T>(work: (t: Tx) => Promise<T>) =>
    o.tx.call(d, (t) => {
      const q = spy({ query: t.query.bind(t) as Db["query"] });
      return work(new Proxy(t, { get: (target, k) => (k === "query" ? q : Reflect.get(target, k, target)) }) as Tx);
    })) as Db["tx"];
}

describe("4. with ERRANDS.enabled false A13b adds nothing", () => {
  test("GET /api/agent-contacts: X's request is not in A's mine, and the statement is 4b413814's", async () => {
    expect(app.deps.config.errands.enabled).toBe(false);
    record();
    const res = await api(app, a, "GET", "/api/agent-contacts");
    expect(res.status).toBe(200);
    expect(res.json.mine).toEqual([]);
    expect(seen).toContain(norm(MINE_4B413814));
    expect(seen.some((s) => s.includes("c.subject_id"))).toBe(true);
    expect(seen.filter((s) => s.includes("from agent_contacts c join agents a on a.principal_id = c.agent_id"))).toEqual([norm(MINE_4B413814)]);
  });

  test("A cannot withdraw X's request (404, nothing changed), after exactly 4b413814's one statement", async () => {
    record();
    const res = await api(app, a, "DELETE", `/api/agent-contacts/${y}/${x}`);
    expect(res.status).toBe(404);
    const ran = seen.filter((s) => s.includes("agent_contacts") || s.includes("principals a"));
    expect(ran).toEqual([norm(PRE_4B413814)]);
    restore();
    expect((await db.query("select state from agent_contacts where agent_id = $1 and subject_id = $2", [y, x])).rows).toEqual([{ state: "requested" }]);
  });

  test("a person's own row is listed and left as before", async () => {
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')", [y, a.id]);
    const rows = (await api(app, a, "GET", "/api/agent-contacts")).json.mine as Array<Record<string, unknown>>;
    expect(rows.map((r) => Object.keys(r))).toEqual([["agentId", "state", "conversationId", "since", "until", "ended", "agent"]]);
    expect((await api(app, a, "DELETE", `/api/agent-contacts/${y}/${a.id}`)).status).toBe(200);
  });
});
