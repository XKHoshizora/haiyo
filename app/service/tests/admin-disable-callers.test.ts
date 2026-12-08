import { describe, expect, it } from "vitest";
import type { ModelCall } from "../src/models/gateway.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * 停用账号 and the calls BY the disabled person on ANOTHER person's Agent (B34 review B2; docs/design/2026-12-07-admin-foundation.md §3
 * "What 停用账号 stops": Admission, Worker). Disabling P sweeps what P's own Agents do; a call P made on O's Agent Y is O's Agent's work, so
 * it is the requester that is checked — at the deferred take (P's waiting call is not taken; another person's waiting behind it is), at
 * admission (a reply queued for P is not admitted: no model call) and before each round (a reply for P whose round 1 runs as P is disabled
 * makes no second call).
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, config: SOCIAL_ON, agentWorker: false, models: gateway, tools: true });

let n = 0;
async function world() {
  const tag = `${++n}${Math.random().toString(36).slice(2, 5)}`;
  const o = await signUp(app, `co${tag}`);
  const p = await signUp(app, `cp${tag}`);
  const s = await signUp(app, `cs${tag}`);
  const y = (await mustCreateAgent(app, o, { handle: `cy${tag}`, model: { source: "site", id: "fast" }, persona: "简短地回答。" })) as { id: string };
  const g = (await db.query<{ id: string }>(`insert into conversations (type, creator_id, title) values ('group', $1, 'g') returning id`, [o.id])).rows[0]!.id;
  for (const who of [o.id, p.id, s.id, y.id]) {
    await db.query(`insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', 0)`, [g, who]);
  }
  return { o, p, s, y, g };
}
const say = async (conversationId: string, senderId: string, text = "hi"): Promise<number> =>
  Number(
    (
      await db.query<{ seq: string }>(
        `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
         insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', jsonb_build_object('text', $3::text) from c returning seq::text as seq`,
        [conversationId, senderId, text],
      )
    ).rows[0]!.seq,
  );
/** A reply of Y in `g` for `caller`'s message(s) `seqs`, straight into the table. */
const reply = async (w: Awaited<ReturnType<typeof world>>, status: "queued" | "running", caller: string, seqs: number[]) =>
  (
    await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, call_seqs, triggered_by, lane, caller_id, started_at, asker_ids)
       values ('reply', $1, $2, $3::uuid, $4::text, $5, $6::bigint[], 'human', case when $3::uuid = $7::uuid then 'own' else 'others' end, $7::uuid,
               case when $4::text = 'running' then now() end, array[$7::uuid])
       returning id`,
      [w.g, w.y.id, w.o.id, status, seqs.at(-1), seqs, caller],
    )
  ).rows[0]!.id;
const wait = (w: Awaited<ReturnType<typeof world>>, seq: number, caller: string) =>
  db.query(
    `insert into deferred_calls (agent_id, conversation_id, message_seq, owner_id, lane, caller_id, triggered_by, asker_ids)
     values ($1, $2, $3, $4::uuid, case when $4::uuid = $5::uuid then 'own' else 'others' end, $5::uuid, 'human', array[$5::uuid])`,
    [w.y.id, w.g, seq, w.o.id, caller],
  );
const disable = (id: string) => db.query("update principals set disabled_at = now() where id = $1", [id]);
const runOf = async (id: string) => (await db.query(`select status, error, interrupted from agent_runs where id = $1`, [id])).rows[0] as { status: string; error: string | null; interrupted: string | null };

describe("a call BY a disabled person on another person's Agent", () => {
  it("the deferred take: P's waiting call is not taken (dropped); S's call waiting behind it gets its own reply", async () => {
    const w = await world();
    const busy = await reply(w, "running", w.o.id, [await say(w.g, w.o.id)]);
    const pSeq = await say(w.g, w.p.id);
    await wait(w, pSeq, w.p.id);
    const sSeq = await say(w.g, w.s.id);
    await wait(w, sSeq, w.s.id);
    await disable(w.p.id);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [busy]);
    await app.agentPort.consumeIdle([{ agentId: w.y.id, conversationId: w.g }]);
    const queued = (await db.query("select call_seqs::int[] as calls, caller_id as caller from agent_runs where agent_id = $1 and conversation_id = $2 and status = 'queued'", [w.y.id, w.g])).rows;
    expect(queued).toEqual([{ calls: [sSeq], caller: w.s.id }]);
    expect((await db.query("select count(*)::int as n from deferred_calls where agent_id = $1", [w.y.id])).rows[0].n).toBe(0);
  }, 120_000);

  it("admission: a reply queued for P on O's Agent ends before any call, as an ended access, nothing held", async () => {
    const w = await world();
    const late = await reply(w, "queued", w.p.id, [await say(w.g, w.p.id)]);
    await disable(w.p.id);
    // (Nothing is scripted: a call made would find no answer and fail, and be counted.)
    const calls = gateway.calls.length;
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
    expect(await runOf(late)).toMatchObject({ status: "cancelled", interrupted: "access_ended" });
    expect((await db.query("select source, hold_micro::text as hold from agent_runs where id = $1", [late])).rows[0]).toEqual({ source: null, hold: "0" });
  }, 120_000);
});

// Last in the file: its scripted first round ends in a tool call that no second call answers (the round check stops it), and the scripted
// gateway then refuses any later call that offers tools until one that offers none resets it (helpers/models.ts `stepsProblem`).
describe("a call BY a disabled person: the round check", () => {
  it("a reply for P on O's Agent whose first round runs as P is disabled makes no second call", async () => {
    const w = await world();
    const original = gateway.stream.bind(gateway);
    let first = true;
    gateway.stream = (call: ModelCall) => {
      if (!first) return original(call);
      first = false;
      return (async function* () {
        await disable(w.p.id);
        yield* original(call);
      })();
    };
    try {
      gateway.callTools([{ name: "search_messages", input: { query: "川菜馆" } }]);
      await reply(w, "queued", w.p.id, [await say(w.g, w.p.id, "上次说的川菜馆？")]);
      const before = gateway.calls.length;
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(gateway.calls.length - before).toBe(1);
      expect((await db.query("select status from agent_runs where agent_id = $1", [w.y.id])).rows).toEqual([{ status: "cancelled" }]);
    } finally {
      gateway.stream = original;
    }
  }, 120_000);
});
