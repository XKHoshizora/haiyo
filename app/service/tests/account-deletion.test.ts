import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { eraseDue, ERASED_NAME, ERASURE_PLAN, planStatements } from "../src/accounts/erase.ts";
import { DELETION_GRACE_DAYS } from "../src/accounts/withdraw.ts";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { makeInvite } from "../src/auth/invites.ts";
import { api, befriend, cookieHeaderFrom, group, signIn, signUp, TERMS, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { connect } from "./helpers/ws.ts";

/**
 * Deleting one's own account (docs/design/2026-12-16-public-trial-readiness.md, "Deleting an account"; the owner's rulings of 2026-12-16,
 * after WeChat's 注销): the person asks in 设置 with their password and is signed out everywhere; from then on nobody can find, write to or
 * call them or their Agents; a sign-in within 14 days brings everything back; then the account is erased for good — what others can read
 * stays, from 已注销用户, and everything only they could see goes. And the guard: every column that names a principal has its decision.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-deletion-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const blobs = fsBlobStore(dir);
const { app, db } = useApp({ blobs, env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, agentWorker: false });

let n = 0;
async function world() {
  const tag = `${++n}${Math.random().toString(36).slice(2, 5)}`;
  const p = await signUp(app, `dp${tag}`);
  const f = await signUp(app, `df${tag}`);
  const g = await signUp(app, `dg${tag}`);
  const direct = (await befriend(app, p, f)).conversationId;
  const shared = await group(app, p, "老同学", [f, g]);
  return { tag, p, f, g, direct, shared };
}
const del = (who: Actor, password: string) => api(app, who, "POST", "/api/me/delete", { password });
/** The 14 days over: the request moved back in time, then the sweep. */
async function after14Days(id: string) {
  await db.query(`update principals set deletion_requested_at = now() - make_interval(days => $2 + 1) where id = $1`, [id, DELETION_GRACE_DAYS]);
  await eraseDue({ db, blobs, conversations: app.deps.conversations, log: app.log, config: app.deps.config });
}
const say = (who: Actor, conv: string, text: string, txn: string) => api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: txn });

describe("the guard: every column that names a principal has a decision in ERASURE_PLAN", () => {
  it("each foreign key to principals, to the login and to agents, and each principal id held without one, is in the plan, and nothing else", async () => {
    const fks = await db.query<{ col: string }>(
      `select distinct conrelid::regclass::text || '.' || a.attname as col
         from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any(k.conkey)
        where k.contype = 'f' and confrelid in ('principals'::regclass, 'public."user"'::regclass, 'agents'::regclass)
          and connamespace = 'public'::regnamespace`,
    );
    // A column that holds a principal's id with no foreign key: a uuid or an array, named as one (a new one must be decided too).
    const loose = await db.query<{ col: string }>(
      `select c.table_name || '.' || c.column_name as col from information_schema.columns c
        where c.table_schema = 'public' and (c.data_type = 'uuid' or c.data_type = 'ARRAY')
          and c.column_name ~ '(principal|owner|agent|sender|caller|reporter|person|actor|speaker|author|_by$|asker|from_id|to_id|target|member|viewer|initiator|requester|uploader|creator|user|subject|friend|other|setter|^a_id$|^b_id$|lo_id|hi_id|peer|matched|operator)'
          and not exists (select 1 from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any(k.conkey)
                           where k.contype = 'f' and k.conrelid = ('public.' || quote_ident(c.table_name))::regclass and a.attname = c.column_name)`,
    );
    const inSchema = new Set([...fks.rows, ...loose.rows].map((r) => r.col.replace(/"/g, "").replace(/^public\./, "")));
    const planned = ERASURE_PLAN.map((e) => e.column);
    expect(planned.filter((c, i) => planned.indexOf(c) !== i)).toEqual([]);
    expect({ undecided: [...inSchema].filter((c) => !planned.includes(c)).sort(), notInSchema: planned.filter((c) => !inSchema.has(c)).sort() }).toEqual({ undecided: [], notInSchema: [] });
    for (const e of ERASURE_PLAN) expect([e.column, e.why.length > 0]).toEqual([e.column, true]);
    expect(planStatements().length).toBe(ERASURE_PLAN.filter((e) => e.act === "delete" || e.act === "null").length);
  });
});

describe("POST /api/me/delete", () => {
  it("a wrong password changes nothing (403 wrong_password)", async () => {
    const w = await world();
    const r = await del(w.p, "not-the-password");
    expect(r).toMatchObject({ status: 403, json: { error: "wrong_password" } });
    expect((await api(app, w.p, "GET", "/api/me")).status).toBe(200);
    expect((await db.query("select deletion_requested_at from principals where id = $1", [w.p.id])).rows[0].deletion_requested_at).toBeNull();
  });

  it("with the password: signed out everywhere, a mail saying until when a sign-in brings it back, and the date 14 days on", async () => {
    const w = await world();
    const second = cookieHeaderFrom((await signIn(app, w.p.email, w.p.password)).headers["set-cookie"]);
    const r = await del(w.p, w.p.password);
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    const asked = (await db.query<{ at: Date }>("select deletion_requested_at as at from principals where id = $1", [w.p.id])).rows[0]!.at;
    expect(new Date(r.json.finalAt).getTime() - asked.getTime()).toBe(DELETION_GRACE_DAYS * 24 * 3600_000);
    expect((await api(app, w.p, "GET", "/api/me")).status).toBe(401);
    expect((await api(app, { cookie: second }, "GET", "/api/me")).status).toBe(401);
    const mail = (await db.query<{ body: string }>("select body from mail_outbox where recipient = $1 and kind = 'account_deletion'", [w.p.email])).rows;
    expect(mail).toHaveLength(1);
    expect(mail[0]!.body).toContain("取消删除");
    expect(mail[0]!.body.includes("重新发起")).toBe(true);
  });

  it("from then on nobody can find them, write to them in their direct chat, or have their Agent answer; the group keeps what they said", async () => {
    const w = await world();
    const x = (await mustCreateAgent(app, w.p, { handle: `dx${w.tag}` })) as { id: string };
    expect((await api(app, w.p, "POST", `/api/conversations/${w.shared}/members`, { principalId: x.id })).status).toBe(201);
    expect((await say(w.p, w.shared, "大家好", `dh${w.tag}`)).status).toBe(201);
    expect((await del(w.p, w.p.password)).status).toBe(200);
    expect((await api(app, w.g, "GET", `/api/principals/lookup?handle=${w.p.handle}`)).status).toBe(404);
    expect(await say(w.f, w.direct, "在吗", `dd${w.tag}`)).toMatchObject({ status: 403, json: { error: "cannot_send", reason: "account_closed" } });
    // A mention of their Agent starts nothing (no run).
    const before = (await db.query("select count(*)::int as n from agent_runs where agent_id = $1", [x.id])).rows[0].n;
    expect((await say(w.f, w.shared, `@${w.p.handle}.dx${w.tag} 在吗`, `dm${w.tag}`)).status).toBe(201);
    expect((await db.query("select count(*)::int as n from agent_runs where agent_id = $1", [x.id])).rows[0].n).toBe(before);
    // What they said in the group is still there for the others.
    const read = await api(app, w.f, "GET", `/api/conversations/${w.shared}/messages`);
    expect(read.json.messages.some((m: { text?: string }) => m.text === "大家好")).toBe(true);
  });

  it("a sign-in within the 14 days restores access to the account and its conversations", async () => {
    const w = await world();
    expect((await del(w.p, w.p.password)).status).toBe(200);
    const res = await signIn(app, w.p.email, w.p.password);
    expect(res.statusCode).toBe(200);
    // The answer says so, for the page to say it: this once — the next sign-in is an ordinary one.
    expect(res.json().deletionWithdrawn).toBe(true);
    expect((await signIn(app, w.p.email, w.p.password)).json()).not.toHaveProperty("deletionWithdrawn");
    const back = { cookie: cookieHeaderFrom(res.headers["set-cookie"]) };
    expect((await api(app, back, "GET", "/api/me")).status).toBe(200);
    expect((await db.query("select deletion_requested_at from principals where id = $1", [w.p.id])).rows[0].deletion_requested_at).toBeNull();
    expect((await say(w.f, w.direct, "回来啦", `db${w.tag}`)).status).toBe(201);
    expect((await api(app, w.g, "GET", `/api/principals/lookup?handle=${w.p.handle}`)).status).toBe(200);
  });

  it("a friend with their chat open is told at once that they left, and that they are back; what the chat says is asked again and right", async () => {
    const w = await world();
    const friend = await connect(app, w.f);
    // (In a group with them, and no more. They are told of the group once, when it is made.)
    const other = await signUp(app, `do${w.tag}`);
    await befriend(app, w.f, other);
    const inGroup = await connect(app, other);
    const together = await group(app, w.f, "一起吃饭", [w.p, other]);
    const ofGroup = () => inGroup.events.filter((e) => e.type === "conversation" && e.id === together);
    await inGroup.waitFor((e) => e.type === "conversation" && e.id === together);
    const canSend = async () => (await api(app, w.f, "GET", `/api/conversations/${w.direct}`)).json.canSend;
    const told = (from: number) => friend.waitFor((e) => e.type === "conversation" && e.id === w.direct, { from, timeoutMs: 3000 });
    expect(await canSend()).toEqual({ ok: true });

    let from = friend.events.length;
    expect((await del(w.p, w.p.password)).status).toBe(200);
    await told(from);
    expect(await canSend()).toEqual({ ok: false, reason: "account_closed" });

    from = friend.events.length;
    expect((await signIn(app, w.p.email, w.p.password)).statusCode).toBe(200);
    await told(from);
    expect(await canSend()).toEqual({ ok: true });
    // The next sign-in brings nobody back, and is told to nobody; who has no chat with them is told nothing at all.
    from = friend.events.length;
    expect((await signIn(app, w.p.email, w.p.password)).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(friend.events.slice(from).filter((e) => e.type === "conversation")).toEqual([]);
    expect(ofGroup()).toHaveLength(1);
  });

  it("the back office sees the request and its date (personSummary)", async () => {
    const w = await world();
    expect((await del(w.p, w.p.password)).status).toBe(200);
    const { personSummary } = await import("../src/admin/reads/people.ts");
    const s = await db.tx((t) => personSummary(t, app.deps.config, w.p.id, { operatorId: "00000000-0000-4000-8000-000000000000", role: "owner" }));
    expect(s?.disabled).toBe(false);
    expect(s?.deleting).toBe(true);
    expect(new Date(s!.deletion!.finalAt).getTime() - new Date(s!.deletion!.requestedAt).getTime()).toBe(DELETION_GRACE_DAYS * 24 * 3600_000);
  });
});

describe("after 14 days: erased for good", () => {
  it("the login, the e-mail, their Agents, notes, keys and own chats go; the others read what they said from 已注销用户; the address can sign up again", async () => {
    const w = await world();
    const x = (await mustCreateAgent(app, w.p, { handle: `de${w.tag}` })) as { id: string; conversationId: string };
    expect((await api(app, w.p, "POST", `/api/conversations/${w.shared}/members`, { principalId: x.id })).status).toBe(201);
    expect((await say(w.p, w.shared, "我先走了", `dl${w.tag}`)).status).toBe(201);
    expect((await say(w.p, x.conversationId, "只有我能看", `do${w.tag}`)).status).toBe(201);
    await db.query("insert into owner_notes (owner_id, text) values ($1, '我喜欢猫')", [w.p.id]);
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [w.p.id, w.g.id]);
    expect((await del(w.p, w.p.password)).status).toBe(200);

    await after14Days(w.p.id);

    const tomb = (await db.query("select display_name, handle::text as handle, auth_user_id, avatar_key, erased_at from principals where id = $1", [w.p.id])).rows[0];
    expect(tomb.display_name).toBe(ERASED_NAME);
    expect(tomb.handle).not.toBe(w.p.handle);
    expect(tomb.auth_user_id).toBeNull();
    expect(tomb.erased_at).not.toBeNull();
    expect((await db.query(`select count(*)::int as n from "user" where email = $1`, [w.p.email])).rows[0].n).toBe(0);
    // Of their mails only the last letter is there (tests/account-erasure.test.ts).
    expect((await db.query("select kind from mail_outbox where recipient = $1", [w.p.email])).rows).toEqual([{ kind: "account_erased" }]);
    expect((await db.query("select count(*)::int as n from erasures where principal_id = $1", [w.p.id])).rows[0].n).toBe(1);
    // Gone: notes, friendships, blocks, the account row; the Agent deleted and named 已注销用户; their own chat empty.
    for (const [sql, param] of [
      ["select count(*)::int as n from owner_notes where owner_id = $1", w.p.id],
      ["select count(*)::int as n from friendships where a_id = $1 or b_id = $1", w.p.id],
      ["select count(*)::int as n from blocks where blocker_id = $1", w.p.id],
      ["select count(*)::int as n from accounts where principal_id = $1", w.p.id],
    ] as const) expect([sql, (await db.query(sql, [param])).rows[0].n]).toEqual([sql, 0]);
    const agent = (await db.query("select a.deleted_at, a.persona, p.display_name from agents a join principals p on p.id = a.principal_id where a.principal_id = $1", [x.id])).rows[0];
    expect(agent.deleted_at).not.toBeNull();
    expect(agent.persona).toBe("");
    expect(agent.display_name).toBe(ERASED_NAME);
    const own = (await db.query<{ body: unknown }>("select body from messages where conversation_id = $1 and kind <> 'system'", [x.conversationId])).rows;
    expect(own.every((m) => JSON.stringify(m.body) === '{"erased":true}')).toBe(true);
    // The group: they and their Agent left it; what they said is still there, from 已注销用户, and nobody can open them.
    expect((await db.query("select count(*)::int as n from memberships where conversation_id = $1 and principal_id = any($2::uuid[]) and left_seq is null", [w.shared, [w.p.id, x.id]])).rows[0].n).toBe(0);
    const read = await api(app, w.f, "GET", `/api/conversations/${w.shared}/messages`);
    const said = read.json.messages.find((m: { text?: string }) => m.text === "我先走了");
    expect(said).toBeTruthy();
    expect(read.json.principals[w.p.id]).toMatchObject({ displayName: ERASED_NAME, erased: true });
    // The group passed to a person still in it (the earliest one left).
    expect([w.f.id, w.g.id]).toContain((await db.query("select creator_id from conversations where id = $1", [w.shared])).rows[0].creator_id);
    // The direct chat stays readable for the friend; nobody can write there.
    expect((await api(app, w.f, "GET", `/api/conversations/${w.direct}/messages`)).status).toBe(200);
    expect((await say(w.f, w.direct, "还在吗", `dx2${w.tag}`)).status).toBe(403);
    // Signing in is no longer possible. The address can make a new account, but the old handle is nobody's ever again (only its hash is
    // kept: the owner's ruling) — the ordinary "taken" answer, for its former person too.
    expect((await signIn(app, w.p.email, w.p.password)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await db.query("select count(*)::int as n from principals where handle = $1", [w.p.handle])).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int as n from reserved_handles where handle = $1", [w.p.handle])).rows[0].n).toBe(0);
    const register = async (handle: string) =>
      api(app, null, "POST", "/api/register", { inviteCode: (await makeInvite(db, { ttlHours: 1 })).code, email: w.p.email, password: "another-password-1", displayName: "新的我", handle, ...TERMS });
    expect((await register(w.p.handle)).json).toMatchObject({ error: "handle_taken" });
    expect((await register(`n${w.p.handle}`.slice(0, 24))).status).toBe(201);
  });

  it("an id on the erasure list whose row came back (a restored backup) is erased again by the sweep", async () => {
    const w = await world();
    await db.query("insert into erasures (principal_id) values ($1)", [w.p.id]);
    await eraseDue({ db, blobs, conversations: app.deps.conversations, log: app.log, config: app.deps.config });
    expect((await db.query("select display_name, erased_at from principals where id = $1", [w.p.id])).rows[0]).toMatchObject({ display_name: ERASED_NAME });
    expect((await api(app, w.p, "GET", "/api/me")).status).toBe(401);
  });

  it("nothing happens before the 14 days are over", async () => {
    const w = await world();
    expect((await del(w.p, w.p.password)).status).toBe(200);
    await eraseDue({ db, blobs, conversations: app.deps.conversations, log: app.log, config: app.deps.config });
    expect((await db.query("select erased_at from principals where id = $1", [w.p.id])).rows[0].erased_at).toBeNull();
  });
});
