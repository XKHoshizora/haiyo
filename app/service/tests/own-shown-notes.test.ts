import { afterEach, describe, expect, it } from "vitest";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * 越用越懂你 T0.2 (docs/design/2026-12-08-knows-you-better.md): a reply in the owner's OWN conversation with the Agent records, with its
 * admission, which newly learned notes it carried (`agent_runs.shown_notes`: `{kind, id, version}`) — only notes `fitNotes` kept, and of
 * those only the ones written or changed within `MEMORY.learn.freshDays`. Nothing of it is sent to anyone: `shownNotes` stays a social
 * reply's key.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false });
afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
});

const FAST = { source: "site", id: "fast" } as const;
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `osn${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
async function world(tag: string) {
  const owner = await signUp(app, `osn_${tag}`);
  const agent = (await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" })) as { id: string; conversationId: string };
  return { owner, agent, conv: agent.conversationId };
}
type World = Awaited<ReturnType<typeof world>>;
const note = async (table: "owner_notes" | "agent_notes", key: string, text: string, age = "0 days", vault = true, strength = 0) =>
  (await db.query<{ id: string; version: string }>(
    `insert into ${table} (${table === "owner_notes" ? "owner_id" : "agent_id"}, text, vault, strength, created_at, updated_at)
     values ($1, $2, $3, $4, now() - $5::interval, now() - $5::interval)
     returning id, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as version`,
    [key, text, vault, strength, age],
  )).rows[0]!;
const lastRun = async (w: World) =>
  (await db.query<{ status: string; shown_notes: Array<{ kind: string; id: string; version: string }> | null }>(
    "select status, shown_notes from agent_runs where agent_id = $1 and conversation_id = $2 and purpose = 'reply' order by created_at desc, id desc limit 1",
    [w.agent.id, w.conv],
  )).rows[0]!;
async function reply(w: World, text: string): Promise<string> {
  await say(w.owner, w.conv, text);
  const before = gateway.calls.length;
  gateway.reply("好的。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return JSON.stringify(gateway.calls.slice(before));
}

describe("a reply in the owner's own conversation records the new notes it carried", () => {
  it("the notes written or changed within freshDays, each at the version read (the vault's too); an older note is carried but not recorded", async () => {
    const w = await world("fresh");
    const fresh = await note("owner_notes", w.owner.id, "FRESH-OWNER 不吃香菜", "2 days");
    const mine = await note("agent_notes", w.agent.id, "FRESH-SELF 回答要短", "13 days", false);
    await note("owner_notes", w.owner.id, "OLD-OWNER 住在杭州", "15 days");
    // Written long ago, corrected yesterday: new again.
    const corrected = await note("agent_notes", w.agent.id, "CORRECTED-SELF 周四开会", "40 days");
    const again = (await db.query<{ version: string }>(
      `update agent_notes set updated_at = now() - interval '1 day' where id = $1 returning to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as version`,
      [corrected.id],
    )).rows[0]!.version;
    const sent = await reply(w, "今天吃什么好");
    for (const shown of ["FRESH-OWNER", "FRESH-SELF", "OLD-OWNER", "CORRECTED-SELF"]) expect([shown, sent.includes(shown)]).toEqual([shown, true]);
    const run = await lastRun(w);
    expect(run.status).toBe("done");
    expect(run.shown_notes).toEqual([
      { kind: "owner", id: fresh.id, version: fresh.version },
      // (A room's notes oldest first: the corrected one was written first.)
      { kind: "self", id: corrected.id, version: again },
      { kind: "self", id: mine.id, version: mine.version },
    ]);
  });

  it("a note fitNotes left out of the passage is not recorded", async () => {
    const w = await world("fit");
    // The owner's room is the last to lose entries: the weakest, oldest-seen first. A passage far over its share loses most of them.
    const kept = await note("owner_notes", w.owner.id, "KEPT-NOTE 常提起的事", "1 day", true, 9);
    const filler = "很长的一条笔记".repeat(400);
    const dropped: string[] = [];
    for (let i = 0; i < 12; i++) dropped.push((await note("owner_notes", w.owner.id, `DROPPED-${i} ${filler}`, "1 day")).id);
    // (12 notes of about 2800 weight each are more than a quarter of the model's 100 000 tokens: `MEMORY.passageShare`.)
    const sent = await reply(w, "你好");
    const run = await lastRun(w);
    const recorded = (run.shown_notes ?? []).map((r) => r.id);
    expect(recorded).toContain(kept.id);
    expect(sent).toContain("KEPT-NOTE");
    const left = dropped.filter((_, i) => !sent.includes(`DROPPED-${i} `));
    expect(left.length).toBeGreaterThan(0);
    for (const id of left) expect(recorded).not.toContain(id);
    // Exactly the new notes that were carried.
    expect(recorded.length).toBe(1 + dropped.length - left.length);
  });

  it("nothing new, memory off, or no persona yet: null; and no reader of the conversation is sent `shownNotes`", async () => {
    const w = await world("none");
    await note("owner_notes", w.owner.id, "OLD-ONLY 很久以前记的", "30 days");
    await reply(w, "在吗");
    expect((await lastRun(w)).shown_notes).toBeNull();

    const fresh = await note("owner_notes", w.owner.id, "NEW-NOW 刚记下的", "1 day");
    await reply(w, "还在吗");
    expect((await lastRun(w)).shown_notes).toEqual([{ kind: "owner", id: fresh.id, version: fresh.version }]);
    const wire = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages as Array<Record<string, unknown>>;
    expect(wire.length).toBeGreaterThan(0);
    for (const m of wire) expect(Object.hasOwn(m, "shownNotes")).toBe(false);

    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: false })).status).toBe(200);
    const sent = await reply(w, "现在呢");
    expect(sent).not.toContain("NEW-NOW");
    expect((await lastRun(w)).shown_notes).toBeNull();
  });

  it("a group reply still records nothing", async () => {
    const w = await world("group");
    const mia = await signUp(app, "osn_group_mia");
    const g = await group(app, w.owner, "读书会", [mia, await signUp(app, "osn_group_tom")]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${g}/members`, { principalId: w.agent.id })).status).toBe(201);
    await note("agent_notes", w.agent.id, "OPEN-SELF 群里也能用", "1 day", false);
    const agentRow = (await db.query<{ handle: string }>("select handle::text as handle from principals where id = $1", [w.agent.id])).rows[0]!;
    await say(w.owner, g, `@${agentRow.handle} 你好`);
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const run = (await db.query<{ status: string; shown_notes: unknown }>("select status, shown_notes from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at desc limit 1", [w.agent.id, g])).rows[0]!;
    expect(run).toEqual({ status: "done", shown_notes: null });
  });
});
