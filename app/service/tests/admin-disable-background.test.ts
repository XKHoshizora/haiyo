import { describe, expect, it } from "vitest";
import { listenersFor } from "../src/agents/proactive/listeners.ts";
import { reserveCalls } from "../src/errands/judge.ts";
import { startNoteJudge } from "../src/memory/judge.ts";
import { ownerActive } from "../src/principals/active.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";

/**
 * 停用账号 and the site's background model calls (B34 review B4; docs/design/2026-12-07-admin-foundation.md §3 "What 停用账号 stops":
 * Admission — "no new run, draft, memory or proactive work is admitted for the person or their Agents"). Each start point asks the one
 * question (principals/active.ts): the persona aid does not claim a disabled owner's persona; the group's judgement has no listener of
 * theirs (so neither the group's flags nor a catch-up — which reads that owner's listener alone — asks anything for them); an errand's
 * judgement (the notes pass, `reveals`, intents) reserves nothing for them; the look's writer: tests/look-writer.test.ts.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "BG_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const judge = scriptedJudge();
const { app, db } = useApp({ env: { ...SITE_ENV, BG_TEST_KEY: "not-a-real-key" }, config: { social: { enabled: true }, judge: JUDGE }, judge, agentWorker: false });

let n = 0;
async function owned() {
  const tag = `${++n}${Math.random().toString(36).slice(2, 5)}`;
  const owner = await signUp(app, `bg${tag}`);
  const agent = (await mustCreateAgent(app, owner, { handle: `bgx${tag}`, persona: "你说话简短。我住在杭州滨江区。" })) as { id: string; conversationId: string };
  return { owner, agent };
}
const disable = (id: string) => db.query("update principals set disabled_at = now() where id = $1", [id]);

describe("the one question", () => {
  it("ownerActive: a person, and an Agent by its owner; a disabled one is not; no such principal is not", async () => {
    const { owner, agent } = await owned();
    expect([await ownerActive(db, owner.id), await ownerActive(db, agent.id)]).toEqual([true, true]);
    await disable(owner.id);
    expect([await ownerActive(db, owner.id), await ownerActive(db, agent.id)]).toEqual([false, false]);
    expect(await ownerActive(db, "00000000-0000-4000-8000-000000000000")).toBe(false);
  });
});

describe("each start point", () => {
  it("the persona aid claims no persona of a disabled owner's Agent (it stays due); another owner's is claimed", async () => {
    const off = await owned();
    const on = await owned();
    for (const a of [off.agent, on.agent]) await db.query("update agents set persona_version = persona_checked_version + 1 where principal_id = $1", [a.id]);
    await disable(off.owner.id);
    const worker = startNoteJudge({ db, config: app.deps.config, judge: null, log: app.log, conversations: app.deps.conversations, closing: new AbortController().signal }, { timer: false });
    const due = async (id: string) => (await db.query<{ due: boolean }>("select persona_version > persona_checked_version as due from agents where principal_id = $1", [id])).rows[0]!.due;
    for (let i = 0; i < 5 && (await due(on.agent.id)); i++) await worker.runOnce();
    await worker.close();
    expect(await due(on.agent.id)).toBe(false);
    expect(await due(off.agent.id)).toBe(true);
  });

  it("the group's judgement: a disabled owner's Agent is no listener (no question asked, no flag, no catch-up window for it)", async () => {
    const off = await owned();
    const g = (await db.query<{ id: string }>(`insert into conversations (type, creator_id, title) values ('group', $1, 'g') returning id`, [off.owner.id])).rows[0]!.id;
    for (const who of [off.owner.id, off.agent.id]) await db.query(`insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', 0)`, [g, who]);
    await db.query("update agents set memory = true where principal_id = $1", [off.agent.id]);
    expect((await listenersFor(db, g, 5)).map((l) => l.ownerId)).toEqual([off.owner.id]);
    await disable(off.owner.id);
    expect(await listenersFor(db, g, 5)).toEqual([]);
    expect(await listenersFor(db, g, 5, { ownerId: off.owner.id })).toEqual([]);
  });

  it("an errand's judgement reserves no call for a disabled owner (refused `disabled`, nothing counted); an active owner's is reserved", async () => {
    const off = await owned();
    const on = await owned();
    await disable(off.owner.id);
    const deps = { db, judge, config: app.deps.config, log: app.log };
    expect(await reserveCalls(deps, off.owner.id, 1, "notes")).toBe("disabled");
    expect(await reserveCalls(deps, on.owner.id, 1, "notes")).toBeNull();
    const used = async (id: string) => (await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from errand_judge_usage where owner_id = $1", [id])).rows[0]!.n;
    expect([await used(off.owner.id), await used(on.owner.id)]).toEqual([0, 1]);
  });
});
