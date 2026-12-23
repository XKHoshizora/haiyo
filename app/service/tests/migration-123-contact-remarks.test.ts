import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { namedMessage } from "../src/push/alert.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 123 (备注名, docs/design/2026-12-09-remark-names.md): ONE table, `contact_remarks (owner_id, target_id, remark, updated_at)` —
 * a person's private name for someone else, never empty, one per owner and target, never for themselves, gone with either
 * principal. (Its 30 characters are held by the route: 176 took them from the column.) Its Down drops it. Through the real runner on this database; whatever happens the last step puts every migration back. The
 * running app meanwhile reads every principal as before 123 — sync, a conversation's messages, the members, the contacts, the search, a
 * push's words: nobody has a remark, nothing fails (principals/remarks.ts `remarksThere`).
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "123_contact_remarks";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const there = async () => (await db.query("select 1 from information_schema.tables where table_schema = 'public' and table_name = 'contact_remarks'")).rowCount === 1;
const put = (owner: string, target: string, remark: string | null) =>
  db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, $3)", [owner, target, remark]);
const rows = async () => (await db.query<{ remark: string; fresh: boolean }>(`select remark, updated_at > now() - interval '1 minute' as fresh from contact_remarks order by remark collate "C"`)).rows; // (byte order: the same on every machine, whatever its locale)

/** A bare person (no membership, no session): what a deleted account's principal row is. */
let bare = 0;
async function person(name: string): Promise<string> {
  const { rows: made } = await db.query<{ id: string }>(
    `with u as (insert into "user" (id, name, email, "emailVerified") values ($2, $1, $2 || '@example.test', true) returning id)
     insert into principals (kind, handle, display_name, auth_user_id) select 'human', $3, $1, id from u returning id`,
    [name, `m123-${++bare}-${Date.now()}`, `m123_bare_${bare}`],
  );
  return made[0]!.id;
}

describe("123: 备注名", () => {
  it("is applied (the last migration or under later ones): one row per owner and target, never empty, never one's own, the time; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    const [a, b, c] = [await person("甲"), await person("乙"), await person("丙")];
    await put(a, b, "老乙");
    await put(b, a, "x".repeat(30));
    await put(a, c, "🙂丙");
    expect(await rows()).toEqual([
      { remark: "x".repeat(30), fresh: true },
      { remark: "老乙", fresh: true },
      { remark: "🙂丙", fresh: true },
    ]);
    await expect(put(a, b, "又一个")).rejects.toThrow(/contact_remarks_pkey/);
    await expect(put(c, a, "")).rejects.toThrow(/remark/);
    await expect(put(c, a, null)).rejects.toThrow(/remark/);
    // The 30 characters are the service's to hold and no longer the column's (176: a locked text is longer than its words): the one route
    // that writes a remark asks `remarkName` (schemas.ts), and answers 31 with a 400 (tests/remarks.test.ts).
    await put(c, a, "y".repeat(31));
    await db.query("delete from contact_remarks where owner_id = $1", [c]);
    await expect(put(c, c, "自己")).rejects.toThrow(/check/);
    await expect(put(c, "00000000-0000-4000-8000-00000000dead", "无人")).rejects.toThrow(/foreign key/);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/contact_remarks/);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/must be undone before 122/);
  });

  it("a row goes with either principal: its owner's account deleted, or the one it names", async () => {
    const [a, b, c] = [await person("丁"), await person("戊"), await person("己")];
    await put(a, b, "a 给 b");
    await put(b, a, "b 给 a");
    await put(c, b, "c 给 b");
    await put(c, a, "c 给 a");
    // The owner's account: what they gave goes, and what was given them.
    await db.query("delete from principals where id = $1", [a]);
    expect((await rows()).map((r) => r.remark)).toEqual(["c 给 b"]);
    // The target's account.
    await db.query("delete from principals where id = $1", [b]);
    expect(await rows()).toEqual([]);
  });

  it("Down drops the table and nothing else; this code on that schema names everyone by their own name and fails nowhere; Up brings it back empty", async () => {
    const owner = await signUp(app, "m123_owner");
    const friend = await signUp(app, "m123_friend");
    const third = await signUp(app, "m123_third");
    const g = await group(app, owner, "备注", [friend, third]);
    const agent = (await mustCreateAgent(app, owner)) as { conversationId: string };
    expect((await api(app, owner, "PUT", `/api/principals/${friend.id}/remark`, { remark: "老朋友" })).status).toBe(200);
    const said = await api(app, friend, "POST", `/api/conversations/${g}/messages`, { text: "你好", clientTxn: "m123-hello" });
    expect(said.status).toBe(201);
    const seq = said.json.message.seq as number;
    const tables = async () => (await db.query<{ n: number }>("select count(*)::int as n from information_schema.tables where table_schema = 'public'")).rows[0]!.n;
    const nameOf = (list: Array<{ id: string; displayName: string; remark?: string }>, id: string) => list.find((p) => p.id === id);
    try {
      await undoAfter(url, NAME);
      const before = await tables();
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await there()).toBe(false);
      expect(await tables()).toBe(before - 1);
      // This code on the older schema: every read that names someone answers, by their own name.
      const sync = await api(app, owner, "GET", "/api/sync");
      expect(sync.status).toBe(200);
      expect(sync.json.unreadTotal).toBe(1); // The group message counts on this schema too, before Agent groups (128).
      expect(nameOf(sync.json.principals, friend.id)).toEqual(expect.not.objectContaining({ remark: expect.anything() }));
      const page = await api(app, owner, "GET", `/api/conversations/${g}/messages`);
      expect(page.status).toBe(200);
      expect(page.json.principals[friend.id].remark).toBeUndefined();
      expect((await api(app, owner, "GET", `/api/conversations/${agent.conversationId}/messages`)).status).toBe(200);
      const members = await api(app, owner, "GET", `/api/conversations/${g}/members`);
      expect(members.status).toBe(200);
      expect(nameOf(members.json.members, friend.id)?.remark).toBeUndefined();
      const social = await api(app, owner, "GET", "/api/social");
      expect(social.status).toBe(200);
      expect(nameOf(social.json.friends, friend.id)?.remark).toBeUndefined();
      expect((await api(app, owner, "GET", `/api/principals/lookup?handle=${friend.handle}`)).json).toEqual(expect.not.objectContaining({ remark: expect.anything() }));
      expect(await namedMessage(db, app.deps.config, owner.id, g, seq, "full")).toMatchObject({ title: "备注", body: "m123_friend：你好" });
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await rows()).toEqual([]);
      // And the table works again at once: the same app sets one and reads it.
      expect((await api(app, owner, "PUT", `/api/principals/${friend.id}/remark`, { remark: "又是老朋友" })).json).toEqual({ id: friend.id, remark: "又是老朋友" });
      expect(nameOf((await api(app, owner, "GET", "/api/sync")).json.principals, friend.id)?.remark).toBe("又是老朋友");
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
