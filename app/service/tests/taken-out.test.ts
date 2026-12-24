import { afterAll, afterEach, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * Somebody taken out of a group is told so (conversations/taken-out.ts): in the sync, however long they were away, and in the `gone` push —
 * until they say 知道了, once for all of their pages. Before this the group was simply missing from their list.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true }, friends: { groups: true, turnDelayMs: 0 } }), agentWorker: false });
afterEach(closeAllSockets);

let n = 0;
const person = () => signUp(app, `out${++n}`);
const takenOut = async (who: Actor) => (await api(app, who, "GET", "/api/sync")).json.takenOut;
const remove = (me: Actor, id: string, who: { id: string }) => api(app, me, "DELETE", `/api/conversations/${id}/members/${who.id}`);
const invite = (me: Actor, id: string, who: { id: string }) => api(app, me, "POST", `/api/conversations/${id}/members`, { principalId: who.id });
const seen = (who: Actor, id: string) => api(app, who, "POST", `/api/conversations/${id}/taken-out/seen`);
const gone = (id: string) => (e: { type: string; id?: string }) => e.type === "gone" && e.id === id;

/** 小林's group of three: its maker, the one who is taken out, and one more. */
async function team(title = "周末爬山小队") {
  const [maker, out, other] = [await person(), await person(), await person()];
  await befriend(app, maker, out);
  await befriend(app, maker, other);
  return { maker, out, other, id: await group(app, maker, title, [out, other]) };
}

describe("being taken out of a group", () => {
  it("is said on every page of whoever was taken out until one of them says 知道了, and to nobody else", async () => {
    const { maker, out, other, id } = await team();
    const [phone, desk] = [await connect(app, out), await connect(app, out)];
    expect((await remove(maker, id, out)).status).toBe(200);
    for (const page of [phone, desk]) expect(await page.next(gone(id))).toEqual({ type: "gone", id, takenOut: { title: "周末爬山小队" } });
    // Away or not, today or in a week: the sync says it as well, and who did it is in neither.
    for (let i = 0; i < 2; i++) expect(await takenOut(out)).toEqual([{ conversationId: id, title: "周末爬山小队" }]);
    for (const who of [maker, other]) expect(await takenOut(who)).toBeUndefined();

    const from = [phone.events.length, desk.events.length];
    expect(await seen(out, id)).toMatchObject({ status: 200, json: { ok: true } });
    for (const [i, page] of [phone, desk].entries()) expect(page.events[await page.waitFor(gone(id), { from: from[i]! })]).toEqual({ type: "gone", id });
    expect(await takenOut(out)).toBeUndefined();
  });

  it("is not said of a group one left oneself, nor to somebody who was asked back since", async () => {
    const { maker, out, other, id } = await team();
    const page = await connect(app, other);
    expect((await remove(other, id, other)).status).toBe(200);
    expect(await page.next(gone(id))).toEqual({ type: "gone", id });
    expect(await takenOut(other)).toBeUndefined();

    expect((await remove(maker, id, out)).status).toBe(200);
    expect((await invite(maker, id, out)).status).toBe(201);
    expect(await takenOut(out)).toBeUndefined();
    // (Leaving by oneself afterwards does not bring the old removal back.)
    expect((await remove(out, id, out)).status).toBe(200);
    expect(await takenOut(out)).toBeUndefined();
  });

  it("gives the name the group had: never one it was given afterwards", async () => {
    const { maker, out, id } = await team("原来的名字");
    expect((await remove(maker, id, out)).status).toBe(200);
    expect((await api(app, maker, "PATCH", `/api/conversations/${id}`, { title: "后来的名字" })).status).toBe(200);
    expect(await takenOut(out)).toEqual([{ conversationId: id, title: null }]);
  });

  it("names several groups, the last one first, and 知道了 is said to one of them", async () => {
    const { maker, out, other, id } = await team("一");
    const second = await group(app, maker, "二", [out, other]);
    for (const g of [id, second]) expect((await remove(maker, g, out)).status).toBe(200);
    expect((await takenOut(out)).map((t: { title: string }) => t.title)).toEqual(["二", "一"]);
    expect((await seen(out, second)).status).toBe(200);
    expect(await takenOut(out)).toEqual([{ conversationId: id, title: "一" }]);
  });

  it("知道了 changes nothing for a member, for somebody else, or in a group that is not there", async () => {
    const { maker, out, other, id } = await team();
    const stays = async () => (await db.query("select principal_id, read_seq, left_seq from memberships where conversation_id = $1 order by principal_id", [id])).rows;
    expect((await remove(maker, id, out)).status).toBe(200);
    const before = await stays();
    for (const who of [maker, other, await person()]) expect((await seen(who, id)).status).toBe(200);
    expect((await seen(out, "00000000-0000-4000-8000-000000000000")).status).toBe(200);
    expect(await stays()).toEqual(before);
    expect(await takenOut(out)).toHaveLength(1);
  });

  it("a watcher whose last Agent the group's maker takes out is told too; one who is left watching still sees the group, and is not", async () => {
    const { maker, out, id } = await team();
    const agent = (await mustCreateAgent(app, out, { handle: `helper${++n}`, name: "小助" })) as { id: string };
    expect((await invite(out, id, agent)).status).toBe(201);
    expect((await api(app, maker, "POST", `/api/conversations/${id}/members/${out.id}/remove`, { keepAgents: true })).status).toBe(200);
    expect(await takenOut(out)).toBeUndefined();
    expect((await remove(maker, id, agent)).status).toBe(200);
    expect(await takenOut(out)).toEqual([{ conversationId: id, title: "周末爬山小队" }]);
  });
});

describe("migration 181", () => {
  const NAME = "181_taken_out";
  afterAll(async () => {
    await runMigrations(testDatabaseUrl(), { quiet: true });
  });

  it("tells nobody of a removal from before it, and its Down takes the index away again", async () => {
    const { maker, out, other, id } = await team();
    const index = async () => (await db.query<{ indexdef: string }>("select indexdef from pg_indexes where schemaname = 'public' and indexname = 'memberships_ended_unread'")).rows;
    expect((await index())[0]!.indexdef).toMatch(/\(principal_id\) WHERE .*left_seq IS NOT NULL.*read_seq < left_seq/);
    await undoAfter(testDatabaseUrl(), NAME);
    await undoMigration(testDatabaseUrl(), NAME, { quiet: true, confirmed: true });
    expect(await index()).toEqual([]);
    expect((await remove(maker, id, out)).status).toBe(200);
    const reading = "select principal_id, read_seq from memberships where conversation_id = $1 and left_seq is null order by principal_id";
    const current = (await db.query(reading, [id])).rows;
    await runMigrations(testDatabaseUrl(), { quiet: true });
    expect(await index()).toHaveLength(1);
    expect(await takenOut(out)).toBeUndefined();
    // Nothing of those still there is read for them.
    expect((await db.query(reading, [id])).rows).toEqual(current);
    expect((await remove(maker, id, other)).status).toBe(200);
    expect(await takenOut(other)).toHaveLength(1);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/drops the index/);
  }, 120_000);
});
