import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { remarksPassage } from "../src/agents/runtime/prompt.ts";
import { ASK_MATERIAL, ASK_NOTES, askAgentTool } from "../src/agents/tools/ask.ts";
import { SEARCH_MESSAGES, type RunScope } from "../src/agents/tools/index.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { readRecord } from "../src/errands/askback.ts";
import { queueClamp } from "../src/errands/basis.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { type Clarify, type Decision, fold, keysOf, namedByStoredKeys, personRow, read, resolveText, type Row, type Verdict } from "../src/errands/resolve.ts";
import { errandsNotBuilt } from "../src/errands/seams.ts";
import { disclosedSet, takeOwed } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { remarksSaid, remarksSaidSql, saidOutward, type RemarksRead } from "../src/principals/remarks.ts";
import type { Queryable } from "../src/db.ts";

/** What `remarksSaid` makes of what `remarksSaidSql` reads for `ownerId` in `conversationId` up to `upTo` (the column, asked alone). */
const saidOf = async (q: Queryable, ownerId: string, conversationId: string, upTo: number) =>
  remarksSaid((await q.query<{ said: RemarksRead }>(`select ${remarksSaidSql()} as said`, [ownerId, conversationId, upTo])).rows[0]!.said);
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedSocial } from "./helpers/social.ts";

/**
 * 备注名, slice 2 (docs/design/2026-12-09-remark-names.md, "Slice 2, revision 1"): in the owner's OWN conversation with their Agent a 备注名
 * is one more name key of an errand's candidate (resolve.ts `keysOf`, `read`, `decide`'s `placed`; ask.ts `circle`, `choicesOf`; askback.ts
 * `isRowKeys`), a `from` a search matches (tools/search.ts `look`, `handleByRemark`), and one passage of the reply's system text naming
 * whom the ones the owner just used mean (remarks.ts `remarksSaidSql`, prompt.ts `remarksPassage`, port-impl.ts `remarked`). Nowhere else:
 * not a group reply, not a social reply, not an errand's opening or step to the person — and never in the log. The pure resolver first,
 * then the real ask tool, the real search tool and the real port through the app's own worker. person errands enabled. Synthetic data.
 */

// ---------- the pure resolver

type Owner = { ownerId: string; ownerName: string; ownerHandle: string };
const ANN: Owner = { ownerId: "A", ownerName: "安娜", ownerHandle: "ann" };
const LIN: Owner = { ownerId: "L", ownerName: "小林", ownerHandle: "lin" };
const BEA: Owner = { ownerId: "B", ownerName: "贝贝", ownerHandle: "bea" };

function agentRow(id: string, name: string, part: string, owner: Owner, flags: Partial<Row> = {}): Row {
  return { id, name, handle: `${owner.ownerHandle}.${part}`, ...owner, self: false, circle: true, own: owner.ownerId === "A", discX: true, only: true, friend: false, rowLive: false, history: false, comemberOnly: false, ...flags };
}
const X = agentRow("X", "小助", "xa", ANN, { self: true });
const P_ZHOU = personRow({ id: "PZ", name: "小周", handle: "zhou" });
const P_ZHOU2 = personRow({ id: "PZ2", name: "小周", handle: "zhou2" });
const P_LI = personRow({ id: "PL", name: "小李", handle: "lili" });
const named = (r: Row, remark: string | null): Row => ({ ...r, remark });

const judgeAll =
  (script: Record<string, Verdict> = {}) =>
  (k: { kind: string; key: string }): Verdict =>
    script[`${k.kind}:${k.key}`] ?? script["*"] ?? "pass";
function summary(d: Decision): string {
  switch (d.outcome) {
    case "selected":
      return `selected ${d.selection.id} by ${d.selection.by} ${d.strong ? "STRONG" : "WEAK"}`;
    case "person":
      return `person ${d.id}`;
    case "ambiguous":
    case "whose":
      return `${d.outcome} ${d.reason} [${d.asked.join(",")}]`;
    default:
      return d.outcome;
  }
}
const resolve = (text: string, rows: Row[], script?: Record<string, Verdict>) => resolveText(text, [X, ...rows], judgeAll(script));
const judgedKeys = (got: ReturnType<typeof resolve>) => got.asked.map((k) => `${k.kind}:${k.key}`);

describe("the resolver: a 备注名 is one more name key of its row", () => {
  test("a person called 小孩 by the owner is selected by 「帮我问问小孩周末有没有空」 — the one key judged is the 备注名, typed as such", () => {
    const got = resolve("帮我问问小孩周末有没有空", [named(P_ZHOU, "小孩"), P_LI]);
    expect(summary(got.decision)).toBe("person PZ");
    expect(judgedKeys(got)).toEqual(["name:小孩"]);
    expect(got.asked[0]).toMatchObject({ kind: "name", key: "小孩", ids: ["PZ"], who: "小孩" });
  });

  test("an Agent likewise: selected by its 备注名 alone, on its own flags (a history: STRONG), the key read the 备注名", () => {
    const amo = agentRow("L1", "阿默", "amo", LIN, { history: true, remark: "小孩" });
    const got = resolve("帮我问问小孩周末有没有空", [amo, P_ZHOU]);
    expect(summary(got.decision)).toBe("selected L1 by name STRONG");
    expect(judgedKeys(got)).toEqual(["name:小孩"]);
    expect(got.decision.outcome === "selected" && got.decision.selection.key.key).toBe("小孩");
    // A friend's Agent with no history: eligible by a 备注名 only it has (unique), as by a name only it has.
    expect(summary(resolve("帮我问问小孩周末有没有空", [agentRow("L1", "阿默", "amo", LIN, { friend: true, remark: "小孩" })]).decision)).toBe("selected L1 by name WEAK");
  });

  test("no name has a shortest length: a 备注名 of one character selects, and so does a name of one character", () => {
    const short = named(P_ZHOU, "妈");
    expect(keysOf(short)).toStrictEqual({ name: "小周", handle: "@zhou", ownerName: null, ownerHandle: "", remark: "妈" });
    const got = resolve("帮我问问妈周末回不回来", [short, P_LI]);
    expect(summary(got.decision)).toBe("person PZ");
    expect(judgedKeys(got)).toEqual(["name:妈"]);
    // Not typed: nothing is judged for it.
    expect(resolve("帮我问问小李周末有没有空", [short]).asked).toEqual([]);
    expect(summary(resolve("帮我问问周明天来不来", [personRow({ id: "PX", name: "周", handle: "zx" })]).decision)).toBe("person PX");
  });

  test("a 备注名 with a sign in it is found without it, by the reading, by the reply's passage and where a name is said to somebody else", () => {
    expect(summary(resolve("帮我问问老婆周末有没有空", [named(P_ZHOU, "老婆❤️"), P_LI]).decision)).toBe("person PZ");
    const given = { remark: "老婆❤️", name: "小周", handle: "zhou" };
    expect(remarksSaid({ names: [given], said: ["帮我问问老婆周末有没有空"] })).toEqual([given]);
    expect(remarksSaid({ names: [given], said: ["周末有没有空"] })).toEqual([]);
    const names = [{ remark: "老婆❤️", name: "小周", its: true }];
    expect(saidOutward({ text: "问问老婆周末来不来", names })).toBe("问问小周周末来不来");
    expect(saidOutward({ text: "问问老婆❤️周末来不来", names })).toBe("问问小周周末来不来");
    // Two people alike but for a sign: each by the one that is just theirs, and neither is left in what goes out.
    const two = [{ remark: "前任💔", name: "阿文", its: false }, { remark: "前任", name: "阿武", its: false }];
    expect(saidOutward({ text: "问问前任来不来", names: two })).toBe("问问阿武来不来");
    expect(saidOutward({ text: "问问前任💔来不来", names: two })).toBe("问问阿文来不来");
  });

  test("two rows sharing a 备注名 → ambiguous, both asked about (two people; a person and an Agent)", () => {
    expect(summary(resolve("帮我问问小孩周末有没有空", [named(P_ZHOU, "小孩"), named(P_LI, "小孩")]).decision)).toBe("ambiguous many [PL,PZ]");
    const amo = agentRow("L1", "阿默", "amo", LIN, { history: true, remark: "小孩" });
    expect(summary(resolve("帮我问问小孩周末有没有空", [named(P_ZHOU, "小孩"), amo]).decision)).toBe("ambiguous many [L1,PZ]");
  });

  test("a row whose own name AND 备注名 both occur is selected — not ambiguous (both keys judged, both denote it)", () => {
    const person = resolve("帮我问问小孩，就是小周，周末有没有空", [named(P_ZHOU, "小孩")]);
    expect(summary(person.decision)).toBe("person PZ");
    expect(judgedKeys(person)).toEqual(["name:小孩", "name:小周"]);
    const amo = agentRow("L1", "阿默", "amo", LIN, { history: true, remark: "小孩" });
    const agent = resolve("问问小孩（阿默）周六行吗", [amo]);
    expect(summary(agent.decision)).toBe("selected L1 by name STRONG");
    expect(judgedKeys(agent)).toEqual(["name:小孩", "name:阿默"]);
  });

  test("`placed`: of a row's two passing names the clean one decides, though typed after a tainted one", () => {
    const amo = agentRow("L1", "阿默", "amo", LIN, { history: true, remark: "小孩" });
    // The own name typed first, tainted (/阿默); the 备注名 later, clean: the 备注名 is the key read — first-found would read the tainted
    // name and refuse it (not eligible by a tainted name).
    const later = resolve("看看 /阿默 那个目录，再帮我问问小孩周六行吗", [amo]);
    expect(judgedKeys(later)).toEqual(["name:阿默", "name:小孩"]);
    expect(later.asked.find((k) => k.key === "阿默")!.occ.every((o) => o.tainted)).toBe(true);
    expect(summary(later.decision)).toBe("selected L1 by name STRONG");
    expect(later.decision.outcome === "selected" && later.decision.selection).toMatchObject({ key: { key: "小孩" }, untainted: true, unique: true });
    // Without the 备注名 the tainted name alone is what it was: not eligible.
    expect(summary(resolve("看看 /阿默 那个目录，再帮我问问周六行吗", [named(amo, null)]).decision)).toBe("whose not_eligible [L1]");
    // The other way round: the 备注名 typed tainted first, the own name clean later — the own name decides.
    const other = resolve("看看 /小孩 那个目录，再帮我问问阿默周六行吗", [amo]);
    expect(summary(other.decision)).toBe("selected L1 by name STRONG");
    expect(other.decision.outcome === "selected" && other.decision.selection.key.key).toBe("阿默");
  });

  test("`placed`: both clean, the key the row has alone decides over one it shares (narrowed by its owner) — STRONG, where the shared name is WEAK", () => {
    const amo = agentRow("L1", "阿默", "amo", LIN, { history: true, remark: "小孩" });
    const twin = agentRow("B1", "阿默", "amo", BEA, { history: true });
    const got = resolve("问问小林的阿默，就是小孩，周六行吗", [amo, twin]);
    expect(summary(got.decision)).toBe("selected L1 by name STRONG");
    expect(got.decision.outcome === "selected" && got.decision.selection).toMatchObject({ key: { key: "小孩" }, unique: true });
    // Without the 备注名: the shared name narrowed by its owner — the same Agent, but WEAK (not unique).
    expect(summary(resolve("问问小林的阿默周六行吗", [named(amo, null), twin]).decision)).toBe("selected L1 by name WEAK");
  });

  test("a row with no 备注名 is keyed exactly as before — no `remark` property at all (absent, or null)", () => {
    for (const r of [P_ZHOU, named(P_ZHOU, null)]) {
      const k = keysOf(r);
      expect(k).toStrictEqual({ name: "小周", handle: "@zhou", ownerName: null, ownerHandle: "" });
      expect(Object.hasOwn(k, "remark")).toBe(false);
    }
    const amo = agentRow("L1", "阿默", "amo", LIN);
    for (const r of [amo, named(amo, null)]) {
      const k = keysOf(r);
      expect(k).toStrictEqual({ name: "阿默", handle: "@lin.amo", ownerName: "小林", ownerHandle: "@lin" });
      expect(Object.hasOwn(k, "remark")).toBe(false);
    }
    // With one: the field, folded as a name key is.
    expect(keysOf(named(P_ZHOU, "Kid Z"))).toStrictEqual({ name: "小周", handle: "@zhou", ownerName: null, ownerHandle: "", remark: "kid z" });
    expect(keysOf({ ...amo, remark: "小孩" })).toStrictEqual({ name: "阿默", handle: "@lin.amo", ownerName: "小林", ownerHandle: "@lin", remark: "小孩" });
    // A stored row's keys are the stored ones, whatever its 备注名 now.
    const stored = keysOf(P_ZHOU);
    expect(keysOf({ ...named(P_ZHOU, "小孩"), stored })).toBe(stored);
  });

  test("a row out of the circle (only in U) gains no key by a 备注名", () => {
    const stranger = agentRow("S1", "Bot", "bot", { ownerId: "K", ownerName: "kai", ownerHandle: "kai" }, { circle: false, remark: "小孩" });
    expect(read("帮我问问小孩", [X, stranger]).keys).toEqual([]);
  });

  test("an ask-back's reply in the 备注名 it showed is read by the stored keys — also after the 备注名 was removed (namedByStoredKeys, decide)", () => {
    const parts = ["帮我问问小周这周末要不要一起旅行", "小孩"];
    const replyAt = fold(parts).partAt[1]!;
    const c: Clarify = { asked: new Set(["PZ", "PZ2"]), replyAt, firstContact: null };
    const storedZ = keysOf(P_ZHOU);
    const storedZ2 = keysOf(named(P_ZHOU2, "小孩"));
    expect(storedZ2.remark).toBe("小孩");
    const asked = [
      { id: "PZ", keys: storedZ },
      { id: "PZ2", keys: storedZ2 },
    ];
    for (const now of [named(P_ZHOU2, "小孩"), P_ZHOU2]) {
      const rows = [X, { ...P_ZHOU, stored: storedZ }, { ...now, stored: storedZ2 }];
      const got = resolveText(parts, rows, judgeAll(), c);
      expect(namedByStoredKeys(got.reading, replyAt, asked)).toEqual(["PZ2"]);
      expect(summary(got.decision)).toBe("person PZ2");
    }
    // Keys stored before there were 备注名 (no field): the reply in that word names nobody of S.
    expect(namedByStoredKeys(read(parts, [X]), replyAt, [{ id: "PZ2", keys: keysOf(P_ZHOU2) }])).toEqual([]);
  });
});

// ---------- the service: the ask tool, the search tool, the port

const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 2000, dailyLimit: 100_000 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
/** Every line the app logged (info and up), across the file: none may hold a 备注名. */
const logLines: string[] = [];
const { app, db } = useApp({
  ...hermetic(
    { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, holdSeconds: 0, intentAt: 0.5, sweepMs: 3_600_000 }) },
    { social: { enabled: true }, judge: JUDGE },
  ),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
  logStream: { write: (l: string) => void logLines.push(l) },
});

const choice = (options: Record<string, string>, top: string, p: number): Record<string, number> => {
  const keys = Object.keys(options);
  return Object.fromEntries(keys.map((k) => [k, k === top ? p : (1 - p) / (keys.length - 1)]));
};
/** Every key judged a recipient; the route `reply`; nothing revealed; an answer continues. */
function answers(_state: string, questions: readonly { key: string; type: string }[]): ScriptedAnswers {
  const out: ScriptedAnswers = {};
  for (const q of questions) {
    if (q.key === "intent") out.intent = choice(INTENT_QUESTION.options, "ask_contact", 0.9);
    else if (q.key === "next") out.next = choice(ROUTE_QUESTION.options, "reply", 0.9);
    else if (q.key === "continues") out.continues = Object.fromEntries(Object.keys(CONTINUES_QUESTION.options).map((o) => [o, o === "answer" ? 0.97 : o === "ack_only" ? 0.03 : 0]));
    else if (q.key === "consults") out.consults = 0.05;
    else if (q.key.startsWith("reveals")) out[q.key] = 0.1;
    else if (q.type !== "choice") out[q.key] = 0.05;
  }
  return out;
}

/** Every 备注名 this file gives. */
const REMARKS = ["小孩", "老李", "管家"];

let a: Actor;
let zhou: Actor;
let li: Actor;
let x: { id: string; own: string; namePart: string };

beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(answers);
  logLines.splice(0);
  a = await signUp(app, "rmkalice");
  zhou = await signUp(app, "rmkzhou");
  li = await signUp(app, "rmkli");
  await db.query("update principals set display_name = '阿丽' where id = $1", [a.id]);
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  await db.query("update principals set display_name = '小李' where id = $1", [li.id]);
  const created = await mustCreateAgent(app, a, { handle: "rmk_x", name: "小助", model: { source: "site", id: "fast" }, persona: "我是小助。" });
  x = { id: created.id as string, own: created.conversationId as string, namePart: "rmk_x" };
  await befriend(app, a, zhou);
  await befriend(app, a, li);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

afterEach(() => {
  // Every scripted model answer used by the test that queued it.
  expect(gateway.pending()).toBe(0);
  // 5: nothing the app logged holds a 备注名 (the capture itself works: the app logged something in every test).
  expect(logLines.length).toBeGreaterThan(0);
  const leaked = logLines.filter((l) => REMARKS.some((r) => l.includes(r)));
  expect(leaked).toEqual([]);
});

const idle = async () => {
  await new Promise((r) => setTimeout(r, 30));
  await app.deps.errands.idle();
};
/** The owner's 备注名 for `target` (expects it kept). */
async function remark(owner: Actor, target: string, name: string | null): Promise<void> {
  const res = await api(app, owner, "PUT", `/api/principals/${target}/remark`, { remark: name });
  expect([res.status, res.json.remark]).toEqual([200, name]);
}

let txn = 0;
/** A message of `sender` in X's own conversation, stored as the send stores it (no run is queued); its seq. */
const ownSay = (sender: string, text: string, clientTxn: string | null = `rmk-own-${++txn}`) =>
  db.tx(async (t) => {
    await lockConversation(t, x.own);
    return Number((await insertMessage(t, x.own, sender, "text", { text }, clientTxn)).seq);
  });
/** A message through the send route (which queues whatever reply it calls); its seq. */
async function say(who: Actor, conv: string, text: string): Promise<number> {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `rmk-say-${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
}
/** The owner's turn in X's own conversation: the message, and an asking run of the owner's own lane answering it (running). */
async function turn(text: string): Promise<{ runId: string; seq: number; scope: RunScope }> {
  const seq = await ownSay(a.id, text);
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
  const runId = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, a.id, seq],
  )).rows[0]!.id;
  const scope = { id: runId, agentId: x.id, ownerId: a.id, conversationId: x.own, roundsWithResults: 0 } as unknown as RunScope;
  return { runId, seq, scope };
}
/** What the app's own ask tool answers the turn (the service's answer, not yet worded for the model). */
const asked = async (t: { runId: string }) => (await app.deps.errands.ask({ runId: t.runId, agentId: x.id, ownerId: a.id, conversationId: x.own })) as unknown as Record<string, unknown>;
/** What the model is shown of the turn's `ask_agent` call. */
const shown = async (t: { scope: RunScope }) => (await askAgentTool({ ...errandsNotBuilt, ask: app.deps.errands.ask }, t.scope)).output as Record<string, unknown>;
/** The asking run's reply delivered (what lets the next turn answer an ask-back, A8). */
const delivered = (runId: string) => ownSay(x.id, "要问哪一位？", runId);
/** The turn's asking run ended, and what X owes in its own conversation taken (as that run's end would take it). */
async function ended(runId: string): Promise<void> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [runId]);
  await idle();
  await db.tx(async (t) => {
    await lockConversation(t, x.own);
    await takeOwed(t, { agentId: x.id, conversationId: x.own }, queueClamp(20, 72));
  });
}
const instructions = async () =>
  (await db.query<{ id: string; outcome: string; matched_id: string | null }>("select id, outcome, matched_id from errand_instructions order by created_at, max_seq")).rows;
const errandsTo = async () => (await db.query<{ target_id: string; target_kind: string }>("select target_id, target_kind from errands where owner_id = $1 order by created_at", [a.id])).rows;
const whos = () => judge.calls.map((c) => JSON.parse(c.state).who as string);
const person = (p: Actor, name: string, extra: Record<string, unknown> = {}) => ({ name, handle: `@${p.handle}`, type: "好友", ...extra });

describe("the ask tool in the owner's own conversation", () => {
  test("an instruction naming a friend by the 备注名 alone starts the errand to that friend — the judgement's `who` is the typed word; the answer names the friend by the real name", async () => {
    await remark(a, zhou.id, "小孩");
    const t = await turn("帮我问问小孩这周末要不要一起去爬山");
    const got = await asked(t);
    // (The started answer's `named` is `principalNow`'s — real name, handle, type; the 备注名 rides only on an ask-back's choices,
    // `choicesOf`, design point 1.)
    expect(got).toEqual({ state: "started", named: [person(zhou, "小周")] });
    expect(whos()).toEqual(["小孩"]);
    expect(JSON.parse(judge.calls[0]!.state)).toEqual({ said: "帮我问问小孩这周末要不要一起去爬山", who: "小孩", others: [] });
    expect(await errandsTo()).toEqual([{ target_id: zhou.id, target_kind: "person" }]);
    const rows = await instructions();
    expect(rows.map((r) => [r.outcome, r.matched_id])).toEqual([["started", zhou.id]]);
    const record = await readRecord(db, rows[0]!.id);
    expect(record?.keys.map((k) => [k.kind, k.key, k.verdict, k.ids])).toEqual([["name", "小孩", "pass", [zhou.id]]]);
    expect(record?.asked).toEqual([{ id: zhou.id, keys: { name: "小周", handle: `@${zhou.handle}`, ownerName: null, ownerHandle: "", remark: "小孩" } }]);
    await ended(t.runId);
  });

  test("ask-back: two friends both 小周, one of them 小孩 to the owner — the choices show `remark` beside that one alone; the owner's reply 「小孩」 is recognised and starts the errand to that one", async () => {
    const zhou2 = await signUp(app, "rmkzhou2");
    await db.query("update principals set display_name = '小周', name_changed_at = now() - interval '30 days' where id = $1", [zhou2.id]);
    await befriend(app, a, zhou2);
    await remark(a, zhou2.id, "小孩");
    const first = await turn("帮我问问小周这周末要不要一起去爬山");
    const out = await shown(first);
    expect(out).toMatchObject({ about: ASK_MATERIAL, state: "ambiguous", note: ASK_NOTES.ambiguous });
    expect(out.handles).toBeUndefined();
    expect(new Set(out.named as unknown[])).toEqual(new Set([person(zhou, "小周"), person(zhou2, "小周", { remark: "小孩" })]));
    // The ask-back stores the 备注名 it showed, beside the choice that has it alone.
    const [back] = await instructions();
    expect(back!.outcome).toBe("ambiguous");
    const record = await readRecord(db, back!.id);
    const keysById = new Map(record!.asked.map((p) => [p.id, p.keys]));
    expect(keysById.get(zhou.id)).toStrictEqual({ name: "小周", handle: `@${zhou.handle}`, ownerName: null, ownerHandle: "" });
    expect(keysById.get(zhou2.id)).toStrictEqual({ name: "小周", handle: `@${zhou2.handle}`, ownerName: null, ownerHandle: "", remark: "小孩" });
    await delivered(first.runId);
    judge.calls.splice(0);
    const reply = await turn("小孩");
    expect(await asked(reply)).toEqual({ state: "started", named: [person(zhou2, "小周")] });
    expect(whos()).toEqual(["小孩"]);
    expect(await errandsTo()).toEqual([{ target_id: zhou2.id, target_kind: "person" }]);
    expect((await instructions()).map((r) => [r.outcome, r.matched_id])).toEqual([["ambiguous", null], ["started", zhou2.id]]);
    await ended(reply.runId);
  });

  test("the reply in the 备注名 the ask-back showed is recognised by its stored keys — also after the owner removed that 备注名 meanwhile", async () => {
    const zhou2 = await signUp(app, "rmkzhou2");
    await db.query("update principals set display_name = '小周', name_changed_at = now() - interval '30 days' where id = $1", [zhou2.id]);
    await befriend(app, a, zhou2);
    await remark(a, zhou2.id, "小孩");
    const first = await turn("帮我问问小周这周末要不要一起去爬山");
    expect((await asked(first)).state).toBe("ambiguous");
    await delivered(first.runId);
    await remark(a, zhou2.id, null);
    const reply = await turn("问小孩吧");
    expect(await asked(reply)).toEqual({ state: "started", named: [person(zhou2, "小周")] });
    expect(await errandsTo()).toEqual([{ target_id: zhou2.id, target_kind: "person" }]);
    await ended(reply.runId);
  });

  test("a 备注名 shared by a friend and a friend's Agent: ambiguous, both choices shown with it (the Agent with its owner)", async () => {
    const kai = await signUp(app, "rmkkai");
    await befriend(app, a, kai);
    const bot = await mustCreateAgent(app, kai, { handle: "bot", name: "Bot", model: { source: "site", id: "fast" } });
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    await remark(a, zhou.id, "小孩");
    await remark(a, bot.id as string, "小孩");
    const out = await shown(await turn("帮我问问小孩这周末要不要一起去爬山"));
    expect(out.state).toBe("ambiguous");
    expect(out.handles).toEqual([`${kai.handle}.bot`]);
    expect(new Set(out.named as unknown[])).toEqual(new Set([person(zhou, "小周", { remark: "小孩" }), { name: "Bot", handle: `@${kai.handle}.bot`, type: "Agent", owner: "rmkkai", remark: "小孩" }]));
    expect(await errandsTo()).toEqual([]);
  });

  test("another owner's 备注名 for the same person never reaches this owner's reading", async () => {
    const bob = await signUp(app, "rmkbob");
    await befriend(app, bob, zhou);
    await remark(bob, zhou.id, "小孩");
    // A has no 小孩: nobody named, nothing judged.
    const none = await turn("帮我问问小孩这周末要不要一起去爬山");
    expect(await asked(none)).toEqual({ state: "not_named" });
    expect(judge.calls).toEqual([]);
    // A's own 小孩 is 小李: that one, never ambiguous with B's 小孩.
    await remark(a, li.id, "小孩");
    const mine = await turn("那帮我问问小孩周六去不去");
    expect(await asked(mine)).toEqual({ state: "started", named: [person(li, "小李")] });
    expect(await errandsTo()).toEqual([{ target_id: li.id, target_kind: "person" }]);
    await ended(mine.runId);
  });
});

// ---------- the search and the passage, through the app's own worker

/** Runs the oldest queued run with the model answering `text`. */
async function runWith(text: string): Promise<ModelCall> {
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await idle();
  return gateway.calls.at(-1)!;
}
const outputs = (call: ModelCall): any[] => (call.steps ?? []).flatMap((s) => s.results.map((r) => r.output));
/** A text message of `senderId` written straight into `conv` (no reply is triggered); its seq. */
async function postAs(conv: string, senderId: string, text: string): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', jsonb_build_object('text', $3::text) from c returning seq`,
    [conv, senderId, text],
  );
  return Number(rows[0]!.seq);
}
/** One reply in `conv` (asked by `asker` with `question`) whose first round calls the search with `input`: what the search gave. */
async function searchOnce(asker: Actor, conv: string, question: string, input: Record<string, unknown>): Promise<any> {
  await say(asker, conv, question);
  gateway.callTools([{ name: SEARCH_MESSAGES, input }]).reply("好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return outputs(gateway.calls.at(-1)!)[0];
}
const texts = (out: any): string[] => (out.results as Array<{ text: string }>).map((r) => r.text);

/** A's group with 小周 and 小李, X in it, each of them having said something there. */
async function groupWithX(): Promise<string> {
  const g = await group(app, a, "饭搭子", [zhou, li]);
  expect((await api(app, a, "POST", `/api/conversations/${g}/members`, { principalId: x.id })).status).toBe(201);
  await postAs(g, zhou.id, "zhou 说：火锅要辣");
  await postAs(g, li.id, "li 说：火锅不要辣");
  return g;
}

describe("search_messages' `from`", () => {
  test("in the own conversation a 备注名 of the owner's names its person — in a group run of the same Agent it names nobody; a 备注名 two people share names nobody", async () => {
    const g = await groupWithX();
    // Before any 备注名: 小孩 is nobody's name.
    expect(texts(await searchOnce(a, x.own, "小孩说过火锅吗？", { query: "火锅", from: "小孩" }))).toEqual([]);
    await remark(a, zhou.id, "小孩");
    expect(texts(await searchOnce(a, x.own, "小孩说过火锅吗？", { query: "火锅", from: "小孩" }))).toEqual(["zhou 说：火锅要辣"]);
    // A group run of the same Agent, asked by the same owner: the 备注名 is no name there (and the real handle is, for the control).
    expect(texts(await searchOnce(a, g, `@${x.namePart} 小周说过火锅吗？`, { query: "火锅", from: zhou.handle }))).toEqual(["zhou 说：火锅要辣"]);
    expect(texts(await searchOnce(a, g, `@${x.namePart} 小孩说过火锅吗？`, { query: "火锅", from: "小孩" }))).toEqual([]);
    // Two people the owner calls 小孩: it names nobody, in the own conversation too.
    await remark(a, li.id, "小孩");
    expect(texts(await searchOnce(a, x.own, "小孩说过火锅吗？", { query: "火锅", from: "小孩" }))).toEqual([]);
    expect(texts(await searchOnce(a, x.own, "小李说过火锅吗？", { query: "火锅", from: li.handle }))).toEqual(["li 说：火锅不要辣"]);
  });

  test("an account written as one is that account, whoever else is called so by a 备注名 or a name; an @ before a name that is no account is a name", async () => {
    await groupWithX();
    const found = async (from: string) => texts(await searchOnce(a, x.own, "谁说过火锅？", { query: "火锅", from }));
    // The owner calls 小李 by what is 小周's account: the bare word is the owner's name for 小李, the account is 小周.
    await remark(a, li.id, zhou.handle);
    expect(await found(zhou.handle)).toEqual(["li 说：火锅不要辣"]);
    expect(await found(`@${zhou.handle}`)).toEqual(["zhou 说：火锅要辣"]);
    expect(await found(`＠${zhou.handle}`)).toEqual(["zhou 说：火锅要辣"]);
    expect(await found(`小周（@${zhou.handle}）｜群成员`)).toEqual(["zhou 说：火锅要辣"]);
    // Nor is somebody that account by having its handle for a name.
    await remark(a, li.id, "小孩");
    const { rows } = await db.query<{ display_name: string }>("select display_name from principals where id = $1", [li.id]);
    await db.query("update principals set display_name = $2 where id = $1", [li.id, zhou.handle]);
    expect((await found(zhou.handle)).sort()).toEqual(["li 说：火锅不要辣", "zhou 说：火锅要辣"].sort());
    expect(await found(`@${zhou.handle}`)).toEqual(["zhou 说：火锅要辣"]);
    await db.query("update principals set display_name = $2 where id = $1", [li.id, rows[0]!.display_name]);
    // No such account here: a remark after an @ is still a remark, and an account beside a name is never taken for one.
    expect(await found("@小孩")).toEqual(["li 说：火锅不要辣"]);
    await remark(a, li.id, "nobody_here");
    expect(await found("@nobody_here")).toEqual(["li 说：火锅不要辣"]);
    expect(await found("小李（@nobody_here）")).toEqual([]);
  });
});

const HEADER = "主人私下给一些人起了备注名";
const passageOf = (...said: Array<[string, Actor, string]>) => remarksPassage(said.map(([r, p, name]) => ({ remark: r, name, handle: p.handle })));
/** Everything a call sent the model, as one string. */
const sent = (call: ModelCall): string => `${call.system}\n${JSON.stringify(call.messages)}`;

test("Outward instructions replace only original mentions, once per word", async () => {
  const prefix = `请问 @${zhou.handle}，`;
  const original = prefix + "妈妈、妈、老板、老板娘、妈妈。";
  const t = await turn(original);
  expect((await asked(t)).state).toBe("started");
  await ended(t.runId);
  const id = (await db.query<{ id: string }>("select id from errands where owner_id = $1 and target_id = $2", [a.id, zhou.id])).rows[0]!.id;
  await db.query("update principals set display_name = $2 where id = $1", [zhou.id, "岚笺"]);
  await db.query("update principals set display_name = $2 where id = $1", [li.id, "禾妈"]);
  await remark(a, zhou.id, "妈");
  await remark(a, li.id, "老板");
  const [out] = (await disclosedSet(db, id)).instructions;
  const expected = [prefix + "岚笺", "岚笺", "禾妈", "老板娘", "岚笺。"];
  expect(out?.split("、").map((part, i) => part === expected[i])).toEqual([true, true, true, true, true]);
});

describe("the passage: whom the 备注名 the owner just used mean", () => {
  test("remarksPassage: one line per 备注名 said, the real name and @handle; nothing for none", () => {
    expect(remarksPassage([])).toBe("");
    expect(remarksPassage([{ remark: "小孩", name: "小周", handle: "zhou" }])).toBe("主人私下给一些人起了备注名，只有主人自己看得到。主人最近的话里出现的：\n- 「小孩」是 小周（@zhou）");
  });

  test("the own conversation's reply: absent when no 备注名 occurs (byte for byte the text without any); last, and only the ones said, when one does", async () => {
    await say(a, x.own, "今天天气不错");
    const plain = String((await runWith("是啊。")).system);
    expect(plain).not.toContain(HEADER);
    await remark(a, zhou.id, "小孩");
    await remark(a, li.id, "老李");
    await say(a, x.own, "明天呢");
    expect(String((await runWith("也不错。")).system)).toBe(plain);
    await say(a, x.own, "帮我问问小孩周末有没有空");
    const one = passageOf(["小孩", zhou, "小周"]);
    expect(one).toBe(`主人私下给一些人起了备注名，只有主人自己看得到。主人最近的话里出现的：\n- 「小孩」是 小周（@${zhou.handle}）`);
    expect(String((await runWith("好的。")).system)).toBe(`${plain}\n\n${one}`);
    // The owner's latest messages: 小孩 still among them; 老李 now too — ordered by the 备注名.
    await say(a, x.own, "老李呢");
    expect(String((await runWith("好的。")).system)).toBe(`${plain}\n\n${passageOf(["小孩", zhou, "小周"], ["老李", li, "小李"])}`);
    expect(await saidOf(db, a.id, x.own, Number.MAX_SAFE_INTEGER)).toEqual([
      { remark: "小孩", name: "小周", handle: zhou.handle },
      { remark: "老李", name: "小李", handle: li.handle },
    ]);
  });

  test("a group reply's request never holds it — though the owner's own conversation does, and the owner typed the 备注名 in the group", async () => {
    const g = await groupWithX();
    await remark(a, zhou.id, "小孩");
    await say(a, x.own, "帮我问问小孩周末有没有空");
    const own = await runWith("好的。");
    expect(String(own.system).endsWith(`\n\n${passageOf(["小孩", zhou, "小周"])}`)).toBe(true);
    await say(a, g, `@${x.namePart} 小孩在群里说了什么？`);
    const call = await runWith("小周说火锅要辣。");
    expect(String(call.system)).toContain(x.namePart);
    expect(sent(call)).not.toContain(HEADER);
    expect(sent(call)).not.toContain(passageOf(["小孩", zhou, "小周"]));
    expect(sent(call)).not.toContain("「小孩」是");
  });

  test("a social reply's request never holds it", async () => {
    await remark(a, zhou.id, "小孩");
    await say(a, x.own, "帮我问问小孩周末有没有空");
    expect(String((await runWith("好的。")).system)).toContain(HEADER);
    const social = await seedSocial(app, { owner: a, agentId: x.id, visitor: li });
    await say(li, social.conversationId, "你好，小孩在吗？");
    const call = await runWith("你好。");
    expect(sent(call)).toContain("你好，小孩在吗");
    expect(sent(call)).not.toContain(HEADER);
    expect(sent(call)).not.toContain("「小孩」是");
  });

  test("an errand to the person the owner named by the 备注名: its opening's and its step's requests name the person by the real name and never hold the mapping", async () => {
    await remark(a, zhou.id, "小孩");
    const t = await turn("帮我问问小孩这周末要不要一起去爬山");
    expect((await asked(t)).state).toBe("started");
    await ended(t.runId);
    const errand = (await db.query<{ id: string }>("select id from errands where owner_id = $1 and target_id = $2", [a.id, zhou.id])).rows[0]!.id;
    const opening = await runWith("小周你好，我是阿丽的 Agent 小助，阿丽想约你这周末一起去爬山，你方便吗？");
    // The owner's instruction reaches the errand's runs with the recipient's 备注名 read as the recipient's own name
    // (remarks.ts `saidOutward`): the word is the owner's private name for the very one the opening is written to.
    expect(sent(opening)).toContain("帮我问问小周这周末要不要一起去爬山");
    expect(sent(opening)).not.toContain("小孩");
    expect(String(opening.system)).toContain("小周");
    expect(sent(opening)).not.toContain(HEADER);
    expect(sent(opening)).not.toContain("「小孩」是");
    const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [errand])).rows[0]!.c;
    expect(s).not.toBeNull();
    const res = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text: "周六可以，几点出发？", clientTxn: `rmk-p-${++txn}`, errandReplyOf: errand });
    expect(res.status).toBe(201);
    await idle();
    const step = await runWith("早上八点在山脚见，可以吗？");
    expect(sent(step)).toContain("几点出发");
    expect(sent(step)).not.toContain(HEADER);
    expect(sent(step)).not.toContain("小孩");
  });

  test("an errand's runs are given every 备注名 of the owner's as the real name: a third person's too", async () => {
    await remark(a, zhou.id, "小孩");
    // (Someone who is no friend of the owner's: no candidate, so the turn names one recipient.)
    const wang = await signUp(app, "rmkwang");
    await db.query("update principals set display_name = '王建国' where id = $1", [wang.id]);
    await remark(a, wang.id, "老李头");
    const liName = "王建国";
    const t = await turn("帮我问问小孩，老李头这周末去不去爬山");
    expect((await asked(t)).state).toBe("started");
    await ended(t.runId);
    const opening = await runWith("小周你好，这周末爬山他去吗？");
    expect(sent(opening)).toContain(`帮我问问小周，${liName}这周末去不去爬山`);
    expect(sent(opening)).not.toContain("小孩");
    expect(sent(opening)).not.toContain("老李头");
  });
});
