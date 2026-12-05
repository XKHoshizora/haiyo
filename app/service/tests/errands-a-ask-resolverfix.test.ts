import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import type { Db } from "../src/db.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { type AskRecord, readRecord, RECORD_CHUNK, recordKeys, recordOf, storeRecord } from "../src/errands/askback.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import type { Judge } from "../src/judge/client.ts";
import { JudgeError } from "../src/judge/client.ts";
import { befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A: the ask tool's conformance fixes (errands-laneA-resolver-review-codex.md): R-f's 30 minutes run from the ask-back's
 * delivery to the reply as stored; a clarification's earlier keys denote by the stored mapping only; R-k's re-read of the whole decision in
 * the transaction that starts the errand; one reservation per instruction across copies, with no lookup-then-acquire gap and a renewed
 * lease; a first contact reaches the asking Agent and its replay; the stored record has no chunk limit; no judge count reserved when no
 * call can be made.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const judge = scriptedJudge();
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
/** The judge passes the keys whose `who` is listed (0.9), fails the others (0.1). */
const passOnly = (...who: string[]) => judge.answer((state) => ({ intent: intentIs(who.includes((JSON.parse(state) as { who: string }).who) ? 0.9 : 0.1) }));
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, ...errands },
});
const tool = (o: { c?: Config; j?: Judge; d?: Db; lease?: { staleSeconds: number; renewMs: number } } = {}) =>
  createAskTool({ db: o.d ?? db, judge: o.j ?? judge, config: o.c ?? config(), log, ...(o.lease ? { lease: o.lease } : {}) });

let a: Actor;
interface AgentOf {
  id: string;
  own: string;
  handle: string;
}
let x: AgentOf;

async function agentOf(owner: Actor, part: string, name: string): Promise<AgentOf> {
  const created = await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } });
  return { id: created.id as string, own: created.conversationId as string, handle: `${owner.handle}.${part}` };
}

/** A message of `sender`, stored `minutesAgo` before now. */
async function message(sender: string, text: string, minutesAgo = 0): Promise<number> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body, created_at) values ($1, $2, $3, 'text', $4::jsonb, now() - make_interval(mins => $5))", [
    x.own,
    seq,
    sender,
    JSON.stringify({ text }),
    minutesAgo,
  ]);
  return seq;
}

async function run(seqs: number[]): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
    [x.own, x.id, a.id, Math.max(...seqs), seqs],
  );
  return rows[0]!.id;
}

/** X's final reply of asking run `runId`, delivered `minutesAgo` before now. */
async function reply(runId: string, minutesAgo = 0, text = "要我联系哪一位？"): Promise<number> {
  const seq = await message(x.id, text, minutesAgo);
  await db.query("update messages set client_txn = $3 where conversation_id = $1 and seq = $2", [x.own, seq, runId]);
  return seq;
}

const ask = (runId: string, o: Parameters<typeof tool>[0] = {}) => tool(o)({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own });
async function turn(text: string, o: Parameters<typeof tool>[0] & { minutesAgo?: number } = {}) {
  const seq = await message(a.id, text, o.minutesAgo ?? 0);
  const runId = await run([seq]);
  return { runId, seq, got: await ask(runId, o) };
}
async function retry(runId: string, o: Parameters<typeof tool>[0] = {}) {
  const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [runId])).rows[0]!.s.map(Number);
  const again = await run(seqs);
  await db.query("update agent_runs set retry_of = $2 where id = $1", [again, runId]);
  return ask(again, o);
}

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const lastRecord = async () => {
  const id = (await db.query<{ id: string }>("select id from errand_instructions order by max_seq desc limit 1")).rows[0]!.id;
  return readRecord(db, id);
};
const settle = () => db.query("update principals set name_changed_at = now() - interval '30 days'");
const targets = async () => (await db.query<{ target_id: string }>("select target_id from errands")).rows.map((r) => r.target_id);

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  a = await signUp(app, "alice");
  x = await agentOf(a, "xa", "小助");
  await settle();
});

describe("R-f: the 30 minutes run from the ask-back's delivery to the reply as stored", () => {
  test("review discrepancy 6: North and South exchange names after the delivered ask-back; `Ask North` stored at minute 29, the judge out, the retry at minute 31 passes North — the original North starts", async () => {
    const north = await agentOf(a, "nn", "North");
    const south = await agentOf(a, "ss", "South");
    await settle();
    const first = await turn("Ask North and South about noon.", { minutesAgo: 40 });
    expect(first.got.state).toBe("ambiguous");
    // Delivered 31 minutes ago; the names exchanged after it.
    await reply(first.runId, 31);
    await db.query("update principals set display_name = 'South' where id = $1", [north.id]);
    await db.query("update principals set display_name = 'North' where id = $1", [south.id]);
    await settle();
    // The owner's reply was stored at minute 29 after the delivery (2 minutes ago); the judge is out on the first processing.
    judge.answer(() => new JudgeError("timeout"));
    const second = await turn("Ask North", { minutesAgo: 2 });
    expect(second.got.state).toBe("unavailable");
    // Processed again now, minute 31: the same timely reply.
    passOnly("North");
    expect((await retry(second.runId)).state).toBe("started");
    expect(await targets()).toEqual([north.id]);
  });

  test("a reply stored 31 minutes after the delivery is a fresh turn, whenever it is processed", async () => {
    const north = await agentOf(a, "nn", "North");
    const south = await agentOf(a, "ss", "South");
    await settle();
    const first = await turn("Ask North and South about noon.", { minutesAgo: 40 });
    await reply(first.runId, 35);
    await db.query("update principals set display_name = 'South' where id = $1", [north.id]);
    await db.query("update principals set display_name = 'North' where id = $1", [south.id]);
    await settle();
    passOnly("North");
    expect((await turn("Ask North", { minutesAgo: 4 })).got.state).toBe("started");
    expect(await targets()).toEqual([south.id]);
  });

  test("a reply stored before the ask-back was delivered confirms nothing (a first contact stays a first contact)", async () => {
    const kai = await signUp(app, "kai");
    const bot = await agentOf(kai, "bot", "Bot");
    await settle();
    const first = await turn(`请联系 @${bot.handle}，把过敏情况告诉它`);
    // (P7b, errands to a person built: with `named`, the Agent by name, handle and owner — P1 item 3.)
    expect(first.got).toEqual({ state: "whose", handles: [bot.handle], named: [{ name: "Bot", handle: `@${bot.handle}`, type: "Agent", owner: "kai" }], reason: "first_contact" });
    // The owner's confirmation is stored first, the asking run's reply after it.
    const early = await message(a.id, `对，就联系 @${bot.handle}`);
    await reply(first.runId);
    const runId = await run([early]);
    const got = await ask(runId);
    expect(got).toEqual({ state: "whose", handles: [bot.handle], named: [{ name: "Bot", handle: `@${bot.handle}`, type: "Agent", owner: "kai" }], reason: "first_contact" });
    expect(await lastRecord()).toMatchObject({ turns: 1, reason: "first_contact" });
  });
});

describe("R-f: the earlier turn's keys denote by the stored mapping only", () => {
  test("review discrepancy 5: `Ask North and South` → owner-only reply; another of the owner's Agents is called North since — the original North starts", async () => {
    const north = await agentOf(a, "nn", "North");
    await agentOf(a, "ss", "South");
    const other = await agentOf(a, "oo", "Other");
    await settle();
    const first = await turn("Ask North and South about noon.");
    expect(first.got.state).toBe("ambiguous");
    await reply(first.runId);
    await db.query("update principals set display_name = 'North' where id = $1", [other.id]);
    await settle();
    const me = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [a.id])).rows[0]!.n;
    passOnly("North");
    expect((await turn(`${me} 的那个`)).got.state).toBe("started");
    expect(await targets()).toEqual([north.id]);
  });
});

describe("R-k: the decision is made again in the transaction that starts the errand", () => {
  test("a twin that appears while the judge is asked: the name is no longer unique — same-named Agents ask back; nothing starts", async () => {
    const amo = await agentOf(a, "yy", "阿默");
    await settle();
    let twin: AgentOf | null = null;
    const slow: Judge = {
      ...judge,
      ask: async (state, questions, signal) => {
        twin ??= await agentOf(a, "tw", "阿默");
        await settle();
        return judge.ask(state, questions, signal);
      },
    };
    const got = await turn("让阿默去问问周六的安排", { j: slow });
    expect(got.got.state).toBe("ambiguous");
    expect([...(got.got.handles ?? [])].sort()).toEqual([amo.handle, twin!.handle].sort());
    expect(await count("errands")).toBe(0);
    expect((await lastRecord())!.asked.map((s) => s.id).sort()).toEqual([amo.id, twin!.id].sort());
  });
});

describe("R-k: one reservation per instruction across copies", () => {
  test("a copy that looked for a stored decision before another stored it and released its reservation answers that decision — it never judges again", async () => {
    await agentOf(a, "yy", "阿默");
    await agentOf(a, "zz", "阿默");
    await settle();
    const first = await turn("让阿默去问问");
    expect(first.got.state).toBe("ambiguous");
    expect(judge.calls).toHaveLength(1);
    // A second copy of the same run whose first lookup saw no stored row (it ran before the first copy's commit).
    let blind = true;
    const late: Db = {
      pool: db.pool,
      tx: (fn) => db.tx(fn),
      close: () => db.close(),
      query: ((sql: string, params?: unknown[]) => {
        if (blind && sql.startsWith("select id, outcome, matched_id from errand_instructions")) {
          blind = false;
          return Promise.resolve({ rows: [], rowCount: 0 });
        }
        return db.query(sql, params);
      }) as Db["query"],
    };
    expect(await ask(first.runId, { d: late })).toEqual(first.got);
    expect(judge.calls).toHaveLength(1);
  });

  test("the holder renews its lease while it decides: a second copy never takes over a live decision, however long the judge takes", async () => {
    await agentOf(a, "yy", "阿默");
    await settle();
    const slow: Judge = {
      ...judge,
      ask: async (state, questions, signal) => {
        await new Promise((done) => setTimeout(done, 2500));
        return judge.ask(state, questions, signal);
      },
    };
    const lease = { staleSeconds: 1, renewMs: 200 };
    const c = { ...config(), judge: { ...JUDGE, timeoutMs: 5000 } };
    const seq = await message(a.id, "让阿默去问问");
    const runId = await run([seq]);
    const one = ask(runId, { j: slow, lease, c });
    await new Promise((done) => setTimeout(done, 1500));
    const two = ask(runId, { j: slow, lease, c });
    const [p, q] = await Promise.all([one, two]);
    expect(p.state).toBe("started");
    expect(q.state).toBe("started");
    expect(judge.calls).toHaveLength(1);
    expect(await count("errands")).toBe(1);
  });

  test("a lease not renewed for its stale time (a dead holder) is taken over", async () => {
    await agentOf(a, "yy", "阿默");
    await settle();
    const seq = await message(a.id, "让阿默去问问");
    const runId = await run([seq]);
    await db.query("insert into errand_marks (key, at) values ($1, now() - interval '5 seconds')", [`errand-deciding:${x.own}:${seq}`]);
    expect((await ask(runId, { lease: { staleSeconds: 2, renewMs: 200 } })).state).toBe("started");
    expect(await count("errand_marks where key like 'errand-deciding:%'")).toBe(0);
  });
});

describe("R-a: a first contact reaches the asking Agent, and its replay", () => {
  test("the answer carries reason first_contact; a retry answers it the same", async () => {
    const kai = await signUp(app, "kai");
    const bot = await agentOf(kai, "bot", "Bot");
    await settle();
    const first = await turn(`请联系 @${bot.handle}`);
    // (P7b, errands to a person built: with `named`, the Agent by name, handle and owner — P1 item 3.)
    expect(first.got).toEqual({ state: "whose", handles: [bot.handle], named: [{ name: "Bot", handle: `@${bot.handle}`, type: "Agent", owner: "kai" }], reason: "first_contact" });
    expect(await retry(first.runId)).toEqual(first.got);
    // Any other ask-back carries no reason.
    await agentOf(a, "yy", "阿默");
    await agentOf(a, "zz", "阿默");
    await settle();
    const amb = await turn("让阿默去问问");
    expect(amb.got).not.toHaveProperty("reason");
    expect(await retry(amb.runId)).not.toHaveProperty("reason");
  });
});

describe("A9: the stored record", () => {
  test("each judged key keeps `who` as the judge was shown it and its score", async () => {
    await agentOf(a, "yy", "阿默");
    await settle();
    await turn("让 阿默 去问问");
    expect((await lastRecord())!.keys).toEqual([{ kind: "name", key: "阿默", who: "阿默", verdict: "pass", score: 0.9, ids: [expect.any(String)] }]);
  });

  test("the chunked encoding has no 1 000-chunk limit: 1 200 chunks read back whole, in any order, and a gap reads as nothing", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const big: AskRecord = {
      v: 2,
      reason: "cap",
      strong: null,
      saidSha256: "0".repeat(64),
      turns: 1,
      asked: [],
      mapped: [],
      keys: [{ kind: "name", key: "k".repeat(RECORD_CHUNK * 900), who: "w", verdict: null, score: null, ids: [] }],
    };
    const keys = recordKeys(id, big);
    expect(keys.length).toBeGreaterThan(1000);
    expect(recordOf(id, [...keys].reverse())).toEqual(big);
    expect(recordOf(id, keys.filter((_, i) => i !== 500))).toBeNull();
    // Through the database (keys read back in the table's order).
    const instr = (await db.query<{ id: string }>(
      `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome) values ($1, 1, '{1}', $2, 'ambiguous') returning id`,
      [x.own, await run([await message(a.id, "x")])],
    )).rows[0]!.id;
    await storeRecord(db, instr, big);
    expect(await readRecord(db, instr)).toEqual(big);
  });
});

describe("no judge count is reserved for calls that cannot be made", () => {
  test("intentAt null: unavailable, nothing counted", async () => {
    await agentOf(a, "yy", "阿默");
    await settle();
    expect((await turn("让阿默去问问", { c: config({ intentAt: null }) })).got.state).toBe("unavailable");
    expect(judge.calls).toHaveLength(0);
    expect(await count("errand_judge_usage where calls > 0")).toBe(0);
  });
});

describe("fix round 4, B-ii and B-iii: within the ask-back's 30 minutes a reply that answers it is never resolved afresh", () => {
  /** The instruction's record rewritten exactly as 123d53e1 stored a v1 record (padded chunk numbers, no `mapped`, keys without who/score). */
  async function asV1(instructionId: string): Promise<void> {
    const v2 = (await readRecord(db, instructionId))!;
    const v1 = { v: 1, reason: v2.reason, strong: v2.strong, saidSha256: v2.saidSha256, turns: v2.turns, asked: v2.asked, keys: v2.keys.map((k) => ({ kind: k.kind, key: k.key, verdict: k.verdict, ids: k.ids })) };
    const encoded = Buffer.from(JSON.stringify(v1), "utf8").toString("base64url");
    const keys: string[] = [];
    for (let i = 0, n = 0; i < encoded.length || n === 0; i += 1500, n++) keys.push(`errand-ask:${instructionId}:${String(n).padStart(3, "0")}:${encoded.slice(i, i + 1500)}`);
    await db.query("delete from errand_marks where key like $1", [`errand-ask:${instructionId}:%`]);
    await db.query("insert into errand_marks (key) select unnest($1::text[])", [keys]);
  }
  const lastInstruction = async () => (await db.query<{ id: string }>("select id from errand_instructions order by max_seq desc limit 1")).rows[0]!.id;

  test("B-ii: the re-review's case with a v1 ask-back — names exchanged after it, `Ask North` → the ORIGINAL North starts (the v1 mapping is read, not discarded)", async () => {
    const north = await agentOf(a, "nn", "North");
    const south = await agentOf(a, "ss", "South");
    await settle();
    const first = await turn("Ask North and South about noon.", { minutesAgo: 10 });
    expect(first.got.state).toBe("ambiguous");
    await asV1(await lastInstruction());
    await reply(first.runId, 9);
    await db.query("update principals set display_name = 'South' where id = $1", [north.id]);
    await db.query("update principals set display_name = 'North' where id = $1", [south.id]);
    await settle();
    passOnly("North");
    expect((await turn("Ask North", { minutesAgo: 2 })).got.state).toBe("started");
    expect(await targets()).toEqual([north.id]);
  });

  test("B-ii: an ask-back whose record cannot be read is asked again — nothing is selected and the reply is not resolved afresh", async () => {
    await agentOf(a, "nn", "North");
    await agentOf(a, "ss", "South");
    await settle();
    const first = await turn("Ask North and South about noon.", { minutesAgo: 10 });
    expect(first.got.state).toBe("ambiguous");
    await db.query("delete from errand_marks where key like $1", [`errand-ask:${await lastInstruction()}:%`]);
    await reply(first.runId, 9);
    const got = (await turn("Ask North", { minutesAgo: 2 })).got;
    expect(got).toEqual({ state: "ambiguous", handles: [] });
    expect(await targets()).toEqual([]);
    expect(await lastRecord()).toMatchObject({ reason: "unreadable", asked: [] });
  });

  test("B-iii, the re-review's case: `Ask North and South` shows Lin's North and Bea's South; Lin hides North; the owner renames her own June to North; a timely `Ask North` → not_named, never June", async () => {
    const lin = await signUp(app, "lin");
    const bea = await signUp(app, "bea");
    await befriend(app, a, lin);
    await befriend(app, a, bea);
    const north = await agentOf(lin, "north", "North");
    await agentOf(bea, "south", "South");
    const june = await agentOf(a, "june", "June");
    await settle();
    const first = await turn("Ask North and South about noon.", { minutesAgo: 10 });
    expect(first.got.state).toBe("ambiguous");
    await reply(first.runId, 9);
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [north.id]);
    await db.query("update principals set display_name = 'North' where id = $1", [june.id]);
    await settle();
    const got = (await turn("Ask North", { minutesAgo: 2 })).got;
    expect(got).toEqual({ state: "not_named" });
    expect(await targets()).toEqual([]);
    expect(await lastRecord()).toMatchObject({ reason: "gone", turns: 2 });
  });
});
