import type { FastifyBaseLogger } from "fastify";
import pg from "pg";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { BUILT } from "../src/errands/basis.ts";
import { storeAskNames } from "../src/errands/deliver.ts";
import { continuationOf } from "../src/errands/extension.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { askPerson, type AskPerson } from "../src/errands/to-person.ts";
import { blockPrincipal } from "../src/social/blocks.ts";
import { setBar } from "../src/social/agent-contacts.ts";
import { unfriend } from "../src/social/friends.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { pinToPerson, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

pinToPerson();

/**
 * An errand to a person, P2 fix round 1 (etp-P2-fix-prompt.md), against the test database with `BUILT.toPerson` pinned and the real
 * `askPerson`: A — a person once selected is never re-selected; B — a person thread's report stops adjacency in F1's binding; C — one
 * answer for every lost way to a current friend; D — no `target_kind` in the statements of ordinary paths (errands on). Synthetic data.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };
const judge = scriptedJudge();
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, ...errands },
});

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string; handle: string };
let asked: string[] = [];
let continued = 0;
const recorded: AskPerson = (deps, ask) => {
  asked.push(ask.personId);
  return askPerson(deps, ask);
};
const tool = (o: { person?: AskPerson } = {}) =>
  createAskTool({
    db,
    judge,
    config: config(),
    log,
    askPerson: o.person ?? recorded,
    continues: async () => {
      continued++;
      return "yes";
    },
  });

async function agentOf(owner: Actor, part: string, name: string): Promise<{ id: string; own: string; handle: string }> {
  const created = await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } });
  await db.query("update principals set name_changed_at = now() - interval '30 days' where id = $1", [created.id]);
  return { id: created.id as string, own: created.conversationId as string, handle: `${owner.handle}.${part}` };
}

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

async function run(seqs: number[]): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
    [x.own, x.id, a.id, Math.max(...seqs), seqs],
  );
  return rows[0]!.id;
}

async function turn(text: string, o: { person?: AskPerson; replyToSeq?: number } = {}) {
  const { seq } = await message(x.own, a.id, { text, ...(o.replyToSeq !== undefined ? { replyToSeq: o.replyToSeq } : {}) });
  const runId = await run([seq]);
  return { seq, got: await tool(o)({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own }) };
}

/** An open person errand of X's toward 小周, with S, written straight. */
async function personErrand(): Promise<string> {
  const s = await db.tx(async (t) => (await ensureSocial(t, zhou.id, x.id)).conversationId);
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at, target_kind)
     values ($1, $2, $3, $3, $4, $5, true, 'open', now(), 'person') returning id`,
    [a.id, x.id, zhou.id, x.own, s],
  );
  await storeAskNames(db, rows[0]!.id);
  return rows[0]!.id;
}

/** A report of `errandId` delivered to A in X's own conversation: its message's seq. */
async function reported(errandId: string, text: string): Promise<number> {
  const rep = (await db.query<{ id: string }>("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', 1, 'interim', $2) returning id", [errandId, text])).rows[0]!.id;
  const m = await message(x.own, x.id, { text });
  await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, report_id, message_id) values ($1, $2, $3, 'report', $4, $5)", [errandId, a.id, x.id, rep, m.id]);
  return m.seq;
}

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const zhouNamed = () => ({ name: "小周", handle: `@${zhou.handle}`, type: "好友" });
const ASKED = "帮我问问小周这周末要不要一起去爬山";

/** Every statement text any pool connection sends while `fn` runs. */
async function statements(fn: () => Promise<unknown>): Promise<string[]> {
  const texts: string[] = [];
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const q = args[0] as string | { text?: string } | undefined;
    const text = typeof q === "string" ? q : q?.text;
    if (typeof text === "string") texts.push(text);
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    await fn();
  } finally {
    pg.Client.prototype.query = original;
  }
  return texts;
}

beforeEach(async () => {
  asked = [];
  continued = 0;
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  a = await signUp(app, "alice");
  zhou = await signUp(app, "zhou");
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  x = await agentOf(a, "xa", "小助");
  await befriend(app, a, zhou);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("A: a person once selected is never re-selected", () => {
  test("pinned for this file only: BUILT.toPerson", () => expect(BUILT.toPerson).toBe(true));

  test("P unfriends A between the judgement and the transaction while a friend of the same name exists: nobody is asked, no errand row", async () => {
    const zhou2 = await signUp(app, "zhou2");
    await db.query("update principals set display_name = '小周', name_changed_at = now() - interval '30 days' where id = $1", [zhou2.id]);
    let cut = false;
    const cutting: AskPerson = async (deps, ask) => {
      if (!cut) {
        cut = true;
        // Between the judgement and askPerson's transaction: P unfriends A; a namesake is A's friend now.
        await db.tx((t) => unfriend(t, zhou.id, a.id));
        await befriend(app, a, zhou2);
      }
      return recorded(deps, ask);
    };
    const { got } = await turn(ASKED, { person: cutting });
    expect(got).toEqual({ state: "not_named" });
    expect(asked).toEqual([zhou.id]);
    expect(await count("errands")).toBe(0);
    // Stored as an unreachable ask of P (a not_named row, matched P): a retry answers the same, nobody re-selected.
    expect((await db.query("select outcome, matched_id from errand_instructions")).rows).toEqual([{ outcome: "not_named", matched_id: zhou.id }]);
  });

  test("a namesake appearing (P still a friend, the decision made again no longer P): the neutral answer of a current friend — unreachable, P named; no errand", async () => {
    let cut = false;
    const cutting: AskPerson = async (deps, ask) => {
      if (!cut) {
        cut = true;
        await agentOf(a, "zz", "小周");
      }
      return recorded(deps, ask);
    };
    const { got } = await turn(ASKED, { person: cutting });
    expect(got).toEqual({ state: "unreachable", named: [zhouNamed()] });
    expect(asked).toEqual([zhou.id]);
    expect(await count("errands")).toBe(0);
  });
});

// (P4, the brief's item 5, changed these from "bound to nothing": an unnamed turn under a person report now binds to THAT person errand. What
// fix B guarded stays — the turn is never bound to the older Agent thread behind the person's report.)
describe("B: a person thread's report stops adjacency (F1's binding)", () => {
  async function both(): Promise<{ agentErrand: string; agentSeq: number; personErrand: string; personSeq: number }> {
    const s = await seedErrand(app, { a, state: "open", x: x.id });
    const agentSeq = await reported(s.errand.id, "对方说周六可以");
    const person = await personErrand();
    const personSeq = await reported(person, "小周说周日更好");
    return { agentErrand: s.errand.id, agentSeq, personErrand: person, personSeq };
  }
  const bind = async (replyToSeq?: number) => {
    const { seq } = await message(x.own, a.id, { text: "好的，就周六吧", ...(replyToSeq !== undefined ? { replyToSeq } : {}) });
    return continuationOf(db, { ownerId: a.id, agentId: x.id, conversationId: x.own, seqs: [seq], socialOn: true });
  };

  test("an Agent thread's report, then a person thread's: A's unquoted reply is bound to the person thread, never the Agent one", async () => {
    const { personErrand } = await both();
    expect(await bind()).toMatchObject({ errandId: personErrand, side: "initiator", open: true, otherId: zhou.id, person: true });
  });

  test("quoting the Agent thread's report still binds it", async () => {
    const { agentErrand, agentSeq } = await both();
    expect(await bind(agentSeq)).toMatchObject({ errandId: agentErrand, side: "initiator", open: true });
  });

  test("quoting the person thread's report: bound to the person thread", async () => {
    const { personErrand, personSeq } = await both();
    expect(await bind(personSeq)).toMatchObject({ errandId: personErrand, person: true });
  });

  test("through the tool: the unquoted reply — judged once, the person errand extended through askPerson; no new errand, the Agent thread untouched", async () => {
    const { agentErrand, personErrand } = await both();
    const { got } = await turn("好的，就周六吧");
    expect(got.state).toBe("extended");
    expect(continued).toBe(1);
    expect(asked).toEqual([zhou.id]);
    expect(await count("errands")).toBe(2);
    expect(await count("errand_extensions where errand_id = $1", [personErrand])).toBe(1);
    expect(await count("errand_extensions where errand_id = $1", [agentErrand])).toBe(0);
  });

  test("the Agent thread's report nearest above (the person's older): the Agent thread binds, as adjacency always did", async () => {
    const person = await personErrand();
    await reported(person, "小周说周日更好");
    const s = await seedErrand(app, { a, state: "open", x: x.id });
    await reported(s.errand.id, "对方说周六可以");
    expect(await bind()).toMatchObject({ errandId: s.errand.id });
  });
});

describe("C: one answer for every lost way to a current friend", () => {
  const cuts: Array<[string, () => Promise<unknown>]> = [
    ["P blocks A", () => db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, a.id])],
    ["A blocks P", () => db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [a.id, zhou.id])],
    ["P blocks X", () => db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, x.id])],
    ["X's owner barred by P (停止往来)", () => db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [zhou.id, a.id])],
  ];
  test.each(cuts)("%s, asked by @handle and by name: unreachable, P named — the same answer each time; no errand", async (_name, cut) => {
    await cut();
    expect((await turn(`帮我问问 @${zhou.handle} 周末去不去`)).got).toEqual({ state: "unreachable", named: [zhouNamed()] });
    expect((await turn(ASKED)).got).toEqual({ state: "unreachable", named: [zhouNamed()] });
    expect(asked).toEqual([zhou.id, zhou.id]);
    expect(await count("errands")).toBe(0);
  });

  test("one who is no current friend, by @handle: not_named (not named, not labelled), not judged, nobody asked", async () => {
    await db.tx((t) => unfriend(t, a.id, zhou.id));
    expect((await turn(`帮我问问 @${zhou.handle} 周末去不去`)).got).toEqual({ state: "not_named" });
    expect(judge.calls).toHaveLength(0);
    expect(asked).toEqual([]);
  });

  test("a blocked current friend among a stored list's choices stays listed (a friend's name is no secret to its friend)", async () => {
    const zhou2 = await signUp(app, "zhou2");
    await db.query("update principals set display_name = '小周', name_changed_at = now() - interval '30 days' where id = $1", [zhou2.id]);
    await befriend(app, a, zhou2);
    const first = await turn(ASKED);
    expect(first.got.state).toBe("ambiguous");
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou2.id, a.id]);
    const seqs = [first.seq];
    const again = await run(seqs);
    const replay = await tool()({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own });
    expect(new Set((replay as { named?: unknown[] }).named)).toEqual(new Set([zhouNamed(), { name: "小周", handle: `@${zhou2.handle}`, type: "好友" }]));
  });
});

describe("D: ordinary paths tell a person by target_id = target_owner_id, never by the column target_kind (errands on)", () => {
  test("an unfriend, a block of a person, a block of an Agent and a bar: no statement names target_kind", async () => {
    const bob = await signUp(app, "bob");
    const cat = await signUp(app, "cat");
    const dan = await signUp(app, "dan");
    await befriend(app, a, bob);
    const texts = await statements(async () => {
      await db.tx((t) => unfriend(t, a.id, bob.id));
      await db.tx((t) => blockPrincipal(t, a.id, cat.id));
      await db.tx((t) => blockPrincipal(t, dan.id, x.id));
      await db.tx((t) => setBar(t, a.id, dan.id, "stop"));
    });
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.filter((s) => /target_kind/.test(s))).toEqual([]);
  });

  test("sync with an Agent errand on S: no statement names target_kind", async () => {
    const b = await signUp(app, "bob");
    await befriend(app, a, b);
    await seedErrand(app, { a, b, state: "open" });
    const texts = await statements(async () => {
      expect((await api(app, a, "GET", "/api/sync")).status).toBe(200);
    });
    expect(texts.some((s) => /from errands e/.test(s))).toBe(true);
    expect(texts.filter((s) => /target_kind/.test(s))).toEqual([]);
  });
});
