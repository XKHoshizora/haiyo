import { appendFileSync, existsSync } from "node:fs";
import pg from "pg";
import { describe, expect, it } from "vitest";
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
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), models: gateway, agentWorker: false, tools: true });

const FAST = { source: "site", id: "fast" } as const;
const LOCK = /\bfor\s+(no\s+key\s+update|update|key\s+share|share)\b/i;

interface Counted {
  statements: number;
  locks: number;
}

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
  group: { statements: 121, locks: 28 },
  social: { statements: 116, locks: 29 },
  pause: { statements: 8, locks: 4 },
  interjection: { statements: 19, locks: 4 },
};

const check = (name: string, now: Counted) => {
  console.log(`QUIET ${name} ${JSON.stringify(now)}`);
  expect([name, now]).toEqual([name, BEFORE[name]]);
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

  it("an owner's interjection in a social conversation with the visitor's reply queued", async () => {
    const { owner, agent } = await owned("int");
    const v = await signUp(app, "q_v_int");
    const seeded = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
    await say(v, seeded.conversationId, "你好");
    check("interjection", await counted(async () => {
      await say(owner, seeded.conversationId, "我来说两句");
    }));
  });
});
