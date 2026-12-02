import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { interruptRuns } from "../src/agents/runs.ts";
import { lockAgent } from "../src/agents/store.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedSocial } from "./helpers/social.ts";

/**
 * Errands lane B, fix round 1 (controller ruling a): ORDINARY REPLIES PAY NOTHING. With `ERRANDS.enabled` false, a reply — own, with a
 * tool round, in a group, social — from its queueing to its end, a pause and an owner's interjection in a social conversation make
 * exactly the statements (and take exactly the row locks) they made on `070c83b`, the commit before the feature.
 *
 * The numbers below were MEASURED on `070c83b`: this same file was run against that commit's `app/service` checked out into a scratch
 * directory outside the repository tree (its own `node_modules` a junction to this lane's, its database this lane's test database,
 * already migrated), and its printed counts written here. Every statement any connection of the pool sends is counted
 * (`pg.Client.prototype.query`: the pool's own `query` goes through it), `begin`/`commit` included; a lock is a statement whose text
 * holds `for update`, `for no key update`, `for share` or `for key share`. Nothing of this file depends on the feature: it runs on
 * both commits unchanged.
 */
const gateway = scriptedGateway();
// (Integration part 3, item 4: errands are on by default now; this file's world — errands off — is the operator's switch, set explicitly.)
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: false }) }, { social: { enabled: true } }), models: gateway, agentWorker: false, tools: true });

const FAST = { source: "site", id: "fast" } as const;
const LOCK = /\bfor\s+(no\s+key\s+update|update|key\s+share|share)\b/i;

interface Counted {
  statements: number;
  locks: number;
}

/**
 * A statement's shape: its text with every literal made `?` (quoted strings, numbers not a parameter's) and its white space collapsed —
 * what is the same statement whatever values it was sent with (fix round 2, ruling 10).
 */
const shapeOf = (text: string): string =>
  text
    .replace(/'(?:[^']|'')*'/g, "?")
    .replace(/(?<![$\w])\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim();

/** The set of statement shapes the last `counted` saw, sorted. */
let lastShapes: string[] = [];

/** Everything sent to the database while `fn` runs and until the app is quiet again: how many statements, how many take row locks. */
async function counted(fn: () => Promise<unknown>): Promise<Counted> {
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
    await app.realtime.idle();
    await new Promise((r) => setTimeout(r, 50));
    await app.realtime.idle();
  } finally {
    pg.Client.prototype.query = original;
  }
  // (To see which statements differ: QUIET_DUMP=<file> appends every statement's first 160 characters to that file.)
  const DUMP = import.meta.url.includes("/.work/base/") ? ".work/base.txt" : ".work/head.txt";
  if (existsSync(".work/quiet-dump.on")) appendFileSync(DUMP,`${texts.map((t) => t.replace(/\s+/g, " ").slice(0, 160)).join("\n")}\n----\n`);
  lastShapes = [...new Set(texts.map(shapeOf))].sort();
  return { statements: texts.length, locks: texts.filter((t) => LOCK.test(t)).length };
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<void> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `q${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status}`);
};

async function owned(tag: string) {
  const owner = await signUp(app, `q_o_${tag}`);
  const agent = (await mustCreateAgent(app, owner, { handle: `q_bot_${tag}`, name: "小q", model: FAST, persona: "简短地回答。" })) as { id: string; conversationId: string };
  return { owner, agent, own: agent.conversationId };
}

/**
 * The counts on `070c83b` (measured, see above) and on this commit with errands off: equal. Each scenario is one statement sequence
 * that does not branch on timing (one worker, no background loop, no memory, no proactive scheduler).
 */
// Measured on 070c83b (2026-11-29). On the lane before fix round 1 (1ccad95) this file printed own 94/24, ownTool 114/28, group
// 125/28, social 120/29 and interjection 20/5 (and a pause through its route 16/5 against 15/4): one `select errand_id` per lock of
// the run (begin's two steps, each extension, the end) and per post, and one `errands … for update` per pause and per interjection.
const BEFORE: Record<string, Counted> = {
  own: { statements: 90, locks: 24 },
  ownTool: { statements: 109, locks: 28 },
  // (Fix round 3, measured on 070c83b's copy twice, 2026-11-29.)
  ownAsk: { statements: 90, locks: 24 },
  group: { statements: 121, locks: 28 },
  social: { statements: 116, locks: 29 },
  pause: { statements: 8, locks: 4 },
  interjection: { statements: 19, locks: 4 },
  // (Fix round 4, item 7, measured on 070c83b's copy twice, 2026-11-29.)
  socialOff: { statements: 7, locks: 3 },
};

/**
 * Fix round 2, ruling 10: besides the totals, the SET of statement shapes (`shapeOf`) of each scenario equals 070c83b's — so that no
 * statement replaced by another can hide behind an equal count. Measured the same way as the counts: this file run against 070c83b's copy
 * dumped each scenario's sorted set; its sha256 (first 16 hex digits) is below. The feature changed some statements' TEXT without adding,
 * removing or replacing any; each such change is one entry of `KNOWN`, which turns the statement's shape now back into its shape on
 * 070c83b (a column it also returns, a predicate it also holds). Anything else — a statement more, one fewer, another in its place, another
 * change of text — changes the set.
 */
const BEFORE_SHAPES: Record<string, string> = {
  own: "8512131c71fca0d9",
  ownTool: "1998e5607361f537",
  ownAsk: "8512131c71fca0d9",
  group: "eb73efba527c8d9a",
  social: "9b2527d13646e57a",
  pause: "3f614528c090573a",
  interjection: "7e77e9dc027f274d",
  socialOff: "64031ddbc4b8d7c7",
};
const KNOWN: ReadonlyArray<readonly [now: string, before: string, why: string]> = [
  ["case when $11::boolean and m.sender_id = $1 then r.id::text end as run_id, ", "", "B11: the context's page read also returns the posting run's id"],
  [" and ((m.body -> ?) is distinct from ?::jsonb)", "", "B3: the page, the calls seen and the Agent's search leave out reports (`notReport`)"],
  [" and r.errand_id is null) as foldable", ") as foldable", "B4a: an errand run is never folded into"],
  ["errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq::text as errand_thread_seq, ", "", "B2a: the run's state read also returns its errand columns"],
  [", errand_id, errand_step, errand_turn, errand_revision, errand_thread_seq::text as errand_thread_seq from agent_runs where id = $1", " from agent_runs where id = $1", "B2b: the post's run read also returns its errand columns"],
  ["r.auto_attempt, r.errand_id, ", "r.auto_attempt, ", "fix round 1, ruling a: the claim returns the run's errand id (no read of it later)"],
  [
    " and r.agent_id = $3 returning r.id, r.status, r.error, r.resets_at, r.dismissed_at, r.conversation_id, r.agent_id, r.errand_id, r.errand_step, r.errand_report",
    " returning r.id, r.status, r.error, r.resets_at, r.dismissed_at, r.conversation_id",
    "fix round 1 ruling e and fix round 2 ruling 5: a pause cancels only its Agent's runs, and says which served an errand",
  ],
  ["and status = ? and agent_id = $3 returning id", "and status = ? returning id", "fix round 1, ruling e: a pause marks only its Agent's runs"],
  [", r.owner_id, r.agent_id, r.errand_id, r.errand_step, r.errand_report", ", r.owner_id", "B2b: an interjection says which cancelled runs served an errand"],
  [
    " as found, exists (select ? from agent_runs r where r.purpose = ? and r.status = ? and exists (select ? from conversations c where c.id = r.conversation_id and c.type = ?) and r.errand_id is not null) as errand",
    " as found",
    "fix round 4, item 7: the social switch's cleanup says in its first look whether a queued run there serves an errand",
  ],
  [" and r.status = ? and ($2::boolean or r.errand_id is null) returning", " and r.status = ? returning", "fix round 4, item 7: an errand run the cleanup did not look for is left queued"],
  [
    "(r.source = ? or (r.source = ? and r.billing in (?, ?)))",
    "r.source = ?",
    "external Agents S1 (carried K3): others' use today reads THE one counting predicate (metering/others.ts countsNominalSql) — a provider's chain, or an external one on a key or a vendor",
  ],
  [
    " q.purpose = ? and q.producer = ? and",
    " q.purpose = ? and",
    "external Agents S1: the claim never takes an external Agent's run (agent_runs.producer, migration 086) — its product produces the reply",
  ],
  [
    "x.status = ? and x.producer = ?) < $1",
    "x.status = ?) < $1",
    "external Agents S1 fix round 1 (I8): the claim's count of the owner's running runs is of site runs — an external run running takes its product's slot, none of the site's",
  ],
  [
    "x.lane <> ? and x.producer = ?) < $2",
    "x.lane <> ?) < $2",
    "external Agents S1 fix round 1 (I8): the same for the count of the owner's running runs for others",
  ],
];
// Integration part 2, seam 7 (measured on the integrated tree, both lanes merged, 2026-11-29): the eight scenarios make exactly 070c83b's
// statements, locks and shapes with no entry more — lane A's rewordings (A10's `notReport`, A13a's endings select, A13b's `mine`, fix round
// 4/5's statements) are not on these paths with errands off, or are covered above. Statement TEXT changed off these paths, each a predicate
// more on a statement that was already made, no statement or lock added (decided by reading, no entry needed here as none runs below):
// whispers/store.ts `HIT_READABLE` and memory/catchup.ts `LINES` and proactive/candidates.ts `requestFor` (`notReport`, seam 2); agents/
// context.ts `askFacts` (`e.end_side`, seam 1: only when a replayed page holds an `ask_agent` call, errands on); errands/deliver.ts
// `errandWireOf` (the version and Y's name, seams 4 and 5: only for a page holding an errand's card); messages/read.ts (quoted reports
// join the errand read, which already ran only for pages holding an errand message or a quote of a report).
const asBefore = (shape: string): string => KNOWN.reduce((s, [now, before]) => s.split(now).join(before), shape);
const setHash = (shapes: readonly string[]): string => createHash("sha256").update([...new Set(shapes)].sort().join("\n")).digest("hex").slice(0, 16);

const check = (name: string, now: Counted) => {
  console.log(`QUIET ${name} ${JSON.stringify(now)}`);
  // (Measuring: while `.work/quiet-shapes.on` exists, each scenario's shapes are appended as one JSON line to `.work/shapes-base.jsonl`
  // when this file runs from the baseline's copy, else to `.work/shapes-head.jsonl`.)
  if (existsSync(".work/quiet-shapes.on")) {
    appendFileSync(import.meta.url.includes("/.work/base/") ? ".work/shapes-base.jsonl" : ".work/shapes-head.jsonl", `${JSON.stringify({ name, shapes: lastShapes })}\n`);
  }
  expect([name, now]).toEqual([name, BEFORE[name]]);
  // (On the baseline's own copy the shapes are what was measured; `asBefore` changes none of them.)
  const shapes = lastShapes.map(asBefore);
  const hash = setHash(shapes);
  if (hash !== BEFORE_SHAPES[name]) console.log(`QUIET ${name} shapes (as before):\n${shapes.join("\n")}`);
  expect([name, hash]).toEqual([name, BEFORE_SHAPES[name]]);
};

describe("with errands off, ordinary work makes the statements it made before the feature", () => {
  it("one own-conversation reply, from the owner's message to its end", async () => {
    const { owner, own } = await owned("own");
    gateway.reply("你好。");
    check("own", await counted(async () => {
      await say(owner, own, "你好");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  it("one own-conversation reply with one tool round (its extension between the rounds)", async () => {
    const { owner, own } = await owned("tool");
    gateway.callTools([{ name: "search_messages", input: { query: "川菜馆" } }]).reply("没找到。");
    check("ownTool", await counted(async () => {
      await say(owner, own, "上次说的川菜馆叫什么？");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  // Fix round 3, ruling 6: also with history. A page holding an earlier `ask_agent` call (stored in the reply's body as B11 stores it;
  // written straight into the body here, so that this file runs unchanged on 070c83b, which never stores one): with errands off the call
  // is not offered and the asking reply returns as its text alone — no statement more.
  it("one own-conversation reply whose page holds an earlier ask_agent call", async () => {
    const { owner, agent, own } = await owned("ask");
    gateway.reply("好的，我去问问。");
    await say(owner, own, "去跟小林说周六的事");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await db.query(
      `update messages set body = body || '{"toolCalls":[{"name":"ask_agent","round":1,"outcome":"ok","input":{}}]}'::jsonb
        where conversation_id = $1 and sender_id = $2`,
      [own, agent.id],
    );
    gateway.reply("还在等。");
    check("ownAsk", await counted(async () => {
      await say(owner, own, "后来呢？");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  it("one group reply, from a member's call to its end", async () => {
    const { owner, agent } = await owned("grp");
    const mia = await signUp(app, "q_mia");
    const g = await group(app, owner, "饭搭子", [mia, await signUp(app, "q_ned")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    gateway.reply("在的。");
    check("group", await counted(async () => {
      await say(mia, g, "@q_bot_grp 在吗？");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  it("one social reply, from the visitor's message to its end", async () => {
    const { owner, agent } = await owned("soc");
    const v = await signUp(app, "q_v_soc");
    const seeded = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
    gateway.reply("你好。");
    check("social", await counted(async () => {
      await say(v, seeded.conversationId, "你好");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  it("a pause's ending of an Agent's runs (runs.ts interruptRuns, as the pause route calls it, given the configuration), a reply queued", async () => {
    const { owner, agent, own } = await owned("pau");
    await say(owner, own, "你好");
    check("pause", await counted(() => db.tx(async (t) => interruptRuns(t, await lockAgent(t, agent.id, own), "agent_paused", app.deps.config))));
  });

  // Fix round 2, ruling 6: the REAL pause route. `agents/routes.ts` passes `app.deps.config` to `interruptRuns` (integration part 1), so
  // with errands off a pause through it reads no errand: 070c83b's 15 / 4, measured there by this case (without the configuration it was
  // 16 / 5, one `errands … for update` more).
  it("a pause through its route, a reply queued: the statements of 070c83b", async () => {
    const { owner, agent, own } = await owned("rte");
    await say(owner, own, "你好");
    const now = await counted(async () => {
      expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    });
    console.log(`QUIET pauseRoute ${JSON.stringify(now)}`);
    expect(now).toEqual({ statements: 15, locks: 4 });
  });

  it("an owner's interjection in a social conversation with the visitor's reply queued", async () => {
    const { owner, agent } = await owned("int");
    const v = await signUp(app, "q_v_int");
    const seeded = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
    await say(v, seeded.conversationId, "你好");
    check("interjection", await counted(async () => {
      await say(owner, seeded.conversationId, "我来说两句");
    }));
  });

  // Fix round 4, item 7: with BOTH switches off (errands off in this file's app; the social switch off on this port), the claim's
  // cleanup cancelling an ordinary queued social reply makes no errand statement and takes no extra lock.
  it("both switches off: the claim's cleanup cancels an ordinary queued social reply", async () => {
    const { owner, agent } = await owned("off");
    const v = await signUp(app, "q_v_off");
    const seeded = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
    await say(v, seeded.conversationId, "你好");
    // (Nothing else queued for the claim to take: only the cleanup is measured.)
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where status = 'queued' and conversation_id <> $1", [seeded.conversationId]);
    const { db: pool, blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: pool, config: { ...app.deps.config, social: { ...app.deps.config.social, enabled: false } }, blobs, realtime: app.realtime, conversations, reads, log: app.log });
    check("socialOff", await counted(async () => {
      expect(await port.claimNext()).toBe(null);
    }));
    expect((await db.query<{ status: string }>("select status from agent_runs where conversation_id = $1", [seeded.conversationId])).rows).toEqual([{ status: "cancelled" }]);
  });
});
