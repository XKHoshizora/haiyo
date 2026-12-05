import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { readRecord } from "../src/errands/askback.ts";
import { BUILT } from "../src/errands/basis.ts";
import { storeAskNames } from "../src/errands/deliver.ts";
import { continuationOf } from "../src/errands/extension.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { askPerson, type AskPerson } from "../src/errands/to-person.ts";
import { befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { pinToPerson, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

pinToPerson();

/**
 * An errand to a person, the integrated fix round (etp-INT-fix-prompt.md), A and B — F1's binding never guesses, and the bound errand is the
 * one written: (A i) a turn quoting a message that is no errand report is bound to nothing; (A ii) a delayed report of a superseded person
 * errand stops adjacency (an older thread's report behind it never receives the reply); (B) the errand `continuationOf` bound is carried into
 * `askPerson`'s locked write — closed meanwhile → a NEW errand to P answering the report; another card to P opened meanwhile → never extended.
 * `BUILT.toPerson` pinned for this file. Synthetic data.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };
const judge = scriptedJudge();
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5 },
});

let a: Actor;
let zhou: Actor;
let li: Actor;
let x: { id: string; own: string };
let asked: string[] = [];
/** What the continuation judgement does before it answers `yes` (B: what happens while it is asked). */
let meanwhile: () => Promise<void> = async () => {};
const recorded: AskPerson = (deps, ask) => {
  asked.push(ask.personId);
  return askPerson(deps, ask);
};
const tool = () =>
  createAskTool({
    db,
    judge,
    config: config(),
    log,
    askPerson: recorded,
    continues: async () => {
      await meanwhile();
      return "yes";
    },
  });

async function message(conversation: string, sender: string, body: Record<string, unknown>): Promise<{ seq: number; id: string }> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [conversation])).rows[0]!.seq);
  const { rows } = await db.query<{ id: string }>("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb) returning id::text", [
    conversation,
    seq,
    sender,
    JSON.stringify(body),
  ]);
  return { seq, id: rows[0]!.id };
}

async function turn(text: string, replyToSeq?: number) {
  const { seq } = await message(x.own, a.id, { text, ...(replyToSeq !== undefined ? { replyToSeq } : {}) });
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
  const runId = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, a.id, seq],
  )).rows[0]!.id;
  return tool()({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own });
}

/** A person errand of X's toward `p`, with S, written straight; `state` open (default) or ended. */
async function personErrand(p: Actor, state: "open" | "ended" = "open"): Promise<string> {
  const s = await db.tx(async (t) => (await ensureSocial(t, p.id, x.id)).conversationId);
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, end_reason, opened_at, target_kind)
     values ($1, $2, $3, $3, $4, $5, true, $6, case when $6 = 'ended' then 'cancelled' end, now(), 'person') returning id`,
    [a.id, x.id, p.id, x.own, s, state],
  );
  await storeAskNames(db, rows[0]!.id);
  return rows[0]!.id;
}

let n = 0;
/** A report of `errandId` delivered to A in X's own conversation: its message. */
async function reported(errandId: string, text: string): Promise<{ seq: number; id: string }> {
  const rep = (await db.query<{ id: string }>("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', $3, 'interim', $2) returning id", [errandId, text, ++n])).rows[0]!.id;
  const m = await message(x.own, x.id, { text, report: true });
  await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, report_id, message_id) values ($1, $2, $3, 'report', $4, $5)", [errandId, a.id, x.id, rep, m.id]);
  return m;
}

const bind = async (replyToSeq?: number) => {
  const { seq } = await message(x.own, a.id, { text: "一半就行", ...(replyToSeq !== undefined ? { replyToSeq } : {}) });
  return continuationOf(db, { ownerId: a.id, agentId: x.id, conversationId: x.own, seqs: [seq], socialOn: true });
};
const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;

beforeEach(async () => {
  asked = [];
  meanwhile = async () => {};
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  a = await signUp(app, "alice");
  zhou = await signUp(app, "zhou");
  li = await signUp(app, "li");
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  await db.query("update principals set display_name = '小李' where id = $1", [li.id]);
  const created = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
  x = { id: created.id as string, own: created.conversationId as string };
  await befriend(app, a, zhou);
  await befriend(app, a, li);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("A (i): a turn quoting a message that is no errand report is bound to nothing", () => {
  test("pinned for this file only: BUILT.toPerson", () => expect(BUILT.toPerson).toBe(true));

  test("A's own earlier private message quoted, a person report the nearest above: unbound (no adjacency)", async () => {
    const own = await message(x.own, a.id, { text: "我下周三去医院" });
    const person = await personErrand(zhou);
    await reported(person, "小周问油钱怎么分");
    expect(await bind(own.seq)).toBeNull();
  });

  test("X's ordinary message quoted (after the person report): unbound", async () => {
    const person = await personErrand(zhou);
    await reported(person, "小周问油钱怎么分");
    const plain = await message(x.own, x.id, { text: "好的，我记下了" });
    expect(await bind(plain.seq)).toBeNull();
  });

  test("an Agent thread's report the nearest above, an ordinary message quoted: unbound too (the binding never guesses)", async () => {
    const own = await message(x.own, a.id, { text: "随便说说" });
    const s = await seedErrand(app, { a, state: "open", x: x.id });
    await reported(s.errand.id, "对方说周六可以");
    expect(await bind(own.seq)).toBeNull();
  });

  test("control: the unquoted turn under the person report still binds it; quoting the report binds it", async () => {
    const person = await personErrand(zhou);
    const r = await reported(person, "小周问油钱怎么分");
    expect(await bind()).toMatchObject({ errandId: person, person: true, otherId: zhou.id });
    expect(await bind(r.seq)).toMatchObject({ errandId: person, person: true });
  });

  test("through the tool: quoting A's own message under 小周's report — nothing extended, nobody asked", async () => {
    const own = await message(x.own, a.id, { text: "我下周三去医院" });
    const person = await personErrand(zhou);
    await reported(person, "小周问油钱怎么分");
    const got = await turn("一半就行", own.seq);
    expect(got.state).not.toBe("extended");
    expect(asked).toEqual([]);
    expect(await count("errand_extensions")).toBe(0);
  });
});

describe("A (ii): a delayed report of a superseded person errand stops adjacency", () => {
  /** 小李's open card with a report (Q), then 小周's errand E1 ended and E2 opened after it, then E1's report delivered late (nearest). */
  async function superseded(): Promise<{ q: string; e1: string; e2: string }> {
    const q = await personErrand(li);
    await reported(q, "小李说他也想去");
    const e1 = await personErrand(zhou, "ended");
    // (E2 made after E1: `created_at` strictly later.)
    await db.query("update errands set created_at = now() - interval '1 minute' where id = $1", [e1]);
    const e2 = await personErrand(zhou);
    await reported(e1, "小周问油钱怎么分");
    return { q, e1, e2 };
  }

  test("A's unquoted reply: bound to nothing — never to 小李's older report behind it", async () => {
    await superseded();
    expect(await bind()).toBeNull();
  });

  test("through the tool: nothing extended (小李's card untouched), nobody asked", async () => {
    const { q } = await superseded();
    const got = await turn("一半就行");
    expect(got.state).not.toBe("extended");
    expect(asked).toEqual([]);
    expect(await count("errand_extensions where errand_id = $1", [q])).toBe(0);
  });

  test("control: with no superseded report between, 小李's report nearest above binds 小李's card", async () => {
    const q = await personErrand(li);
    await reported(q, "小李说他也想去");
    expect(await bind()).toMatchObject({ errandId: q, otherId: li.id, person: true });
  });
});

describe("B: the bound errand is the one written", () => {
  test("the bound card closes while the judge is asked: a NEW errand to 小周 answering the report (its own preview), never an extension", async () => {
    const e1 = await personErrand(zhou);
    const r = await reported(e1, "小周问油钱怎么分");
    meanwhile = async () => {
      await db.query("update errands set state = 'ended', end_reason = 'cancelled' where id = $1", [e1]);
    };
    const got = await turn("一半就行");
    expect(got.state).toBe("started");
    expect(asked).toEqual([zhou.id]);
    expect(await count("errand_extensions")).toBe(0);
    const made = (await db.query<{ id: string; state: string; target_id: string }>("select id, state, target_id from errands where owner_id = $1 and id <> $2", [a.id, e1])).rows;
    expect(made).toEqual([{ id: expect.any(String), state: "drafting", target_id: zhou.id }]);
    // The instruction stored with it answers the bound report (`answers`: the opening's input reads it as `answering`).
    const ins = (await db.query<{ id: string; outcome: string }>("select id, outcome from errand_instructions where errand_id = $1", [made[0]!.id])).rows;
    expect(ins.map((i) => i.outcome)).toEqual(["started"]);
    expect((await readRecord(db, ins[0]!.id))?.answers).toBe(r.id);
  });

  test("the bound card closes and X opens another card to 小周 meanwhile: that card is never extended, no second card", async () => {
    const e1 = await personErrand(zhou);
    await reported(e1, "小周问油钱怎么分");
    let e2 = "";
    meanwhile = async () => {
      await db.query("update errands set state = 'ended', end_reason = 'cancelled' where id = $1", [e1]);
      e2 = await personErrand(zhou);
    };
    const got = await turn("一半就行");
    expect(got.state).not.toBe("extended");
    expect(got.state).not.toBe("started");
    expect(await count("errand_extensions")).toBe(0);
    expect(await count("errands where owner_id = $1", [a.id])).toBe(2);
    expect(await count("errand_instructions where errand_id = $1", [e2])).toBe(0);
  });

  test("control: the bound card still open → extended (that card)", async () => {
    const e1 = await personErrand(zhou);
    await reported(e1, "小周问油钱怎么分");
    const got = await turn("一半就行");
    expect(got.state).toBe("extended");
    expect(await count("errand_extensions where errand_id = $1", [e1])).toBe(1);
  });
});
