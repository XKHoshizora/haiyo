import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { DEFAULT_CONTACT_POLICY } from "../src/social/reach.ts";
import { befriend, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, undoAfter } from "./helpers/migrations.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Migration 083 (the owner's decision, 2026-12-05: 「主人是好友，agent 就也得是了」): a new Agent's 「谁可以添加<Agent 名>」 is 「我的好友可以直接添加」
 * (`contacts`, no picks), in the column's default and in `createAgent` alike; an Agent on `ask` that nothing tells from the old default
 * (no picks, not picked, no row ended `narrowed`) moves to it as the owner's press of that option would (applyPolicy: picks replaced by none, no row ended, none created — a waiting request stays waiting). Its Down puts
 * the default back and moves no Agent back. Through the real runner on this database; the last step puts every migration back.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "083_contact_policy_friends";
/** Takes back what was applied after 083 (none yet; the folder's), then 083 itself. */
const undo083 = async () => {
  await undoAfter(url, NAME);
  await undoMigration(url, NAME, sure);
};
afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const columnDefault = async () =>
  (await db.query<{ d: string }>("select column_default as d from information_schema.columns where table_name = 'agents' and column_name = 'contact_policy'")).rows[0]!.d;
const owedColumn = async () =>
  (await db.query<{ n: number }>("select count(*)::int n from information_schema.columns where table_name = 'agent_contacts' and column_name = 'approval_owed'")).rows[0]!.n;
const policyOf = async (id: string) =>
  (await db.query<{ policy: string; picked: boolean; picks: number }>(
    "select contact_policy as policy, contact_picked as picked, (select count(*)::int from agent_contact_picks p where p.agent_id = a.principal_id) as picks from agents a where principal_id = $1",
    [id],
  )).rows[0]!;
const rowsOf = async (agent: string) =>
  (await db.query<{ subject_id: string; state: string; basis: string | null }>("select subject_id, state, basis from agent_contacts where agent_id = $1 order by subject_id", [agent])).rows;

describe("083: an Agent's friends may use it directly", () => {
  it("is applied; the column's default and the creation path both say `contacts` with no picks; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect((await db.query("select 1 from pgmigrations where name = $1", [NAME])).rowCount).toBe(1);
    expect(DEFAULT_CONTACT_POLICY).toBe("contacts");
    expect(await columnDefault()).toBe("'contacts'::text");
    const owner = await signUp(app, "m83_new");
    const made = (await mustCreateAgent(app, owner, { handle: "m83new" })) as { id: string };
    expect(await policyOf(made.id)).toEqual({ policy: "contacts", picked: false, picks: 0 });
    // What the owner's page reads of it: the setting 「我的好友可以直接添加」 selected, nobody picked.
    const view = await app.inject({ method: "GET", url: `/api/agents/${made.id}/contacts`, headers: { cookie: owner.cookie } });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({ policy: "contacts", picked: false, picks: [] });
    expect(DOWN_REMOVES[NAME]).toMatch(/contact_policy/);
    expect(DOWN_REMOVES[NAME]).toMatch(/stays/);
  });

  it("Up moves an `ask` Agent nothing tells from the old default to `contacts` with no picks, as the owner's press would; an owner's demonstrable `ask` (picks, picked, a row ended narrowed) keeps; the other policies untouched, no row ended or made, a waiting request (a friend's too) still waiting; Down puts the default back and moves nobody", async () => {
    const owner = await signUp(app, "m83_owner");
    const friend = await signUp(app, "m83_friend");
    const stranger = await signUp(app, "m83_stranger");
    await befriend(app, owner, friend);
    const agent = async (handle: string) => ((await mustCreateAgent(app, owner, { handle })) as { id: string }).id;
    const plain = await agent("m83plain");
    const withPicks = await agent("m83picks");
    const picked = await agent("m83picked");
    const closed = await agent("m83none");
    const narrowed = await agent("m83narrowed");
    const other = await signUp(app, "m83_other");
    await befriend(app, owner, other);
    try {
      await undo083();
      expect(await last()).toBe("082_proposal_about");
      expect(await columnDefault()).toBe("'ask'::text");
      // The state the code before 083 leaves: three Agents on `ask` (one holding picks, as the route accepts), one `contacts` picked,
      // one `none`; a friend's and a stranger's request waiting on the first, the friend let in on the second by the owner's yes.
      await db.query("update agents set contact_policy = 'ask', contact_picked = false where principal_id = any($1::uuid[])", [[plain, withPicks]]);
      await db.query("update agents set contact_policy = 'ask', contact_picked = true where principal_id = $1", [picked]);
      await db.query("insert into agent_contact_picks (agent_id, person_id) values ($1, $2), ($3, $2)", [withPicks, friend.id, picked]);
      await db.query("update agents set contact_policy = 'none', contact_picked = false where principal_id = $1", [closed]);
      const contactsPicked = await agent("m83cpicked");
      await db.query("update agents set contact_policy = 'contacts', contact_picked = true where principal_id = $1", [contactsPicked]);
      await db.query("insert into agent_contact_picks (agent_id, person_id) values ($1, $2)", [contactsPicked, friend.id]);
      await db.query(
        `insert into agent_contacts (agent_id, subject_id, person_id, state, until) values ($1, $2, $2, 'requested', now() + interval '7 days'), ($1, $3, $3, 'requested', now() + interval '7 days')`,
        [plain, friend.id, stranger.id],
      );
      await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')", [withPicks, friend.id]);
      // The owner had friends in on `contacts`, then chose 需要我同意: the friend's row ended `narrowed`.
      await db.query("update agents set contact_policy = 'ask', contact_picked = false where principal_id = $1", [narrowed]);
      await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, end_reason) values ($1, $2, $2, 'ended', 'narrowed')", [narrowed, friend.id]);
      const before = { plain: await rowsOf(plain), withPicks: await rowsOf(withPicks), messages: (await db.query("select count(*)::int n from messages")).rows[0]!.n };

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await columnDefault()).toBe("'contacts'::text");
      // Only the `ask` nothing tells from 075's default moves; an `ask` the owner demonstrably wrote (picks saved, `contact_picked`,
      // a friend's row ended `narrowed` by a switch from `contacts`) keeps, picks and all.
      expect([await policyOf(plain), await policyOf(withPicks), await policyOf(picked), await policyOf(narrowed)]).toEqual([
        { policy: "contacts", picked: false, picks: 0 },
        { policy: "ask", picked: false, picks: 1 },
        { policy: "ask", picked: true, picks: 1 },
        { policy: "ask", picked: false, picks: 0 },
      ]);
      // The narrowed Agent's other friend still asks; the narrowed friend's row stays ended.
      const otherAdd = await app.inject({ method: "POST", url: "/api/agent-contacts", headers: { cookie: other.cookie }, payload: { agentId: narrowed } });
      expect(otherAdd.json()).toMatchObject({ state: "requested" });
      expect((await rowsOf(narrowed)).find((r) => r.subject_id === friend.id)).toMatchObject({ state: "ended" });
      expect(await policyOf(closed)).toEqual({ policy: "none", picked: false, picks: 0 });
      expect(await policyOf(contactsPicked)).toEqual({ policy: "contacts", picked: true, picks: 1 });
      // No row ended or made, no conversation opened: both requests still wait for the owner (applyPolicy's widening creates nothing).
      expect({ plain: await rowsOf(plain), withPicks: await rowsOf(withPicks), messages: (await db.query("select count(*)::int n from messages")).rows[0]!.n }).toEqual(before);
      expect((await rowsOf(plain)).map((r) => r.state)).toEqual(["requested", "requested"]);

      // A friend adding a moved Agent now is let in directly; a stranger asks (addContact's rules, unchanged).
      const fresh = await agent("m83fresh");
      await db.query("update agents set contact_policy = 'ask' where principal_id = $1", [fresh]);
      await undo083();
      await runMigrations(url, { quiet: true });
      const add = (who: typeof friend) => app.inject({ method: "POST", url: "/api/agent-contacts", headers: { cookie: who.cookie }, payload: { agentId: fresh } });
      expect((await add(friend)).json()).toMatchObject({ state: "live" });
      expect((await add(stranger)).json()).toMatchObject({ state: "requested" });

      expect(await owedColumn()).toBe(1);
      // Down: the default goes back, the owed marks go; nobody moves back.
      await undo083();
      expect(await columnDefault()).toBe("'ask'::text");
      expect(await owedColumn()).toBe(0);
      expect([await policyOf(plain), await policyOf(fresh)]).toEqual([
        { policy: "contacts", picked: false, picks: 0 },
        { policy: "contacts", picked: false, picks: 0 },
      ]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(lastMigration());
  }, 120_000);
});
