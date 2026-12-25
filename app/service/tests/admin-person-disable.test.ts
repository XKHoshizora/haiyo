import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { COMMANDS, REASON_CATEGORIES } from "../src/admin/commands.ts";
import { setHubControl } from "../src/agents/external/contracts.ts";
import { PERMISSIONS } from "../src/admin/permissions.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { discoverable, reach } from "../src/social/reach.ts";
import { api, cookieHeaderFrom, group, signIn, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, type Owner } from "./helpers/operators.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";

/**
 * B3 of the back office (docs/design/2026-12-07-admin-foundation.md §3 "What 停用账号 stops", §4.3 B3; release gate 5): `person.disable`
 * and `person.restore` through the dispatcher. A disable stops the person at four boundaries — Session (sessions deleted, any new one refused
 * at its first use, 401 `account_disabled`), Visibility (their Agents are not there to anyone else), Admission (no call of theirs admitted)
 * and Worker (every lane's queued reply cancelled and running one interrupted, their live errands ended with cause `operator`, the round
 * check) — with one neutral mail; its confirmation's numbers are read before it is confirmed. A restore lifts the person's disable alone.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, ...ADMIN_ENV, RATE_LIMIT_SCALE: "1000" }, config: SOCIAL_ON, agentWorker: false, models: gateway, tools: true });
const on = { social: { enabled: true } } as const;
const FAST = { source: "site", id: "fast" } as const;
/**
 * The app as the people's helpers reach it: on the user host (their `inject` names no host — light-my-request's default `localhost:80` —
 * which, with the host split on, is a host the site does not have; as tests/admin-host.test.ts).
 */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});

beforeEach(async () => {
  await clearOperators(db);
});

let n = 0;
/** P (the person to disable) with Agent X, a visitor V in a social conversation with X, and X in a group with V. */
async function world() {
  const tag = `${++n}${Math.random().toString(36).slice(2, 5)}`;
  const p = await signUp(people, `dp${tag}`);
  const v = await signUp(people, `dv${tag}`);
  const stranger = await signUp(people, `ds${tag}`);
  const x = (await mustCreateAgent(people, p, { handle: `dx${tag}`, model: FAST, persona: "简短地回答。" })) as { id: string; conversationId: string };
  const social = await seedSocial(people, { owner: p, agentId: x.id, visitor: v });
  const g = await group(people, p, "饭搭子", [v, stranger]);
  expect((await api(people, p, "POST", `/api/conversations/${g}/members`, { principalId: x.id })).status).toBe(201);
  return { tag, p, v, stranger, x, social: social.conversationId, g };
}

/** A conversation of its own (one active reply per Agent and conversation). */
const newGroup = async (creator: string) => (await db.query<{ id: string }>(`insert into conversations (type, creator_id, title) values ('group', $1, 'g') returning id`, [creator])).rows[0]!.id;
/** A reply of `agent` (owner `owner`) in `conv`, straight into the table. */
const makeRun = async (o: { conv: string; agent: string; owner: string; status: "queued" | "running"; lane: "own" | "others" | "proactive"; caller: string }) =>
  (
    await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, lane, caller_id, started_at)
       values ('reply', $1, $2, $3, $4, 0, 'human', $5, $6, case when $4 = 'running' then now() end) returning id`,
      [o.conv, o.agent, o.owner, o.status, o.lane, o.caller],
    )
  ).rows[0]!.id;
const runOf = async (id: string) => (await db.query(`select status, error, interrupted from agent_runs where id = $1`, [id])).rows[0] as { status: string; error: string | null; interrupted: string | null };

const send = (owner: Owner, command: string, input: Record<string, unknown>) =>
  owner.b.call("POST", `/api/admin/commands/${command}`, { operationId: randomUUID(), input, reasonCategory: "other", caseRef: "R-1208-1" });
const audit = async () =>
  (await db.query("select command, outcome, target_ids, reason_category, case_ref, fields from admin_audit where actor <> 'maintenance' order by id")).rows;

/**
 * The lines an errand's owners read, each once. One waits in `errand_deliveries` until it is delivered as a message of its owner's own
 * conversation: both are read. (They are told to be one here: a message's code lies locked, and to the database it equals nothing.)
 */
async function linesOf(errandId: string): Promise<Array<{ owner_id: string; code: string }>> {
  const { rows } = await db.query<{ owner_id: string; code: string }>(
    `select owner_id::text, code from errand_deliveries where errand_id = $1 and kind = 'line'
     union all select c.owner_id::text, m.body ->> 'code' from messages m join (select conversation_id, p.owner_id from agent_conversations ac join principals p on p.id = ac.agent_id) c on c.conversation_id = m.conversation_id
      where m.body ->> 'event' = 'errand_line' and m.body ->> 'errandId' = $1::text`,
    [errandId],
  );
  return [...new Map(rows.map((r) => [`${r.owner_id} ${r.code}`, r])).values()];
}

/** Until `check` holds (an after-commit's own transaction), at most ~5 s. */
async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("until: never held");
}

describe("the registry", () => {
  it("person.disable and person.restore share a permission and take only a person's id", () => {
    expect(COMMANDS["person.disable"]).toMatchObject({ permission: "people.disable", danger: "stops-someone" });
    expect(COMMANDS["person.restore"]).toMatchObject({ permission: "people.disable", danger: "normal" });
    for (const name of ["person.disable", "person.restore"]) {
      const c = COMMANDS[name]!;
      expect(PERMISSIONS).toContain(c.permission);
      expect(c.input.safeParse({ personId: randomUUID() }).success).toBe(true);
      expect(c.input.safeParse({ personId: randomUUID(), reason: "spam" }).success).toBe(false);
      expect(c.input.safeParse({ personId: "not-a-uuid" }).success).toBe(false);
      for (const r of c.reasons) expect(REASON_CATEGORIES).toContain(r);
      expect(c.reasons).not.toContain("trial");
    }
  });
});

describe("person.disable (release gate 5: disabling stops active work in every lane)", () => {
  it("the confirmation's numbers before it is confirmed; then every boundary: sessions, every lane's runs, the person's own calls, waiting calls, errands with cause operator, reach, the mail, the receipt and the audit row", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const b = await signUp(people, `db${w.tag}`);
    const y = (await mustCreateAgent(people, b, { handle: `dy${w.tag}` })) as { id: string };
    const y2 = (await mustCreateAgent(people, b, { handle: `dz${w.tag}` })) as { id: string };
    // Two live errands of P's: P's X asks B's Y (P is A, open), and B's Y2 asks P's X (P is the one asked, drafting).
    const asks = await seedErrand(people, { a: w.p, b, x: w.x.id, y: y.id, state: "open" });
    const asked = await seedErrand(people, { a: b, b: w.p, x: y2.id, y: w.x.id, state: "drafting" });
    // Every lane: the owner's own, others' (social and group), the unasked; queued and running. And a memory call of P's (no Agent).
    await db.query("delete from agent_runs where owner_id = $1", [w.p.id]);
    const r = {
      ownRunning: await makeRun({ conv: w.x.conversationId, agent: w.x.id, owner: w.p.id, status: "running", lane: "own", caller: w.p.id }),
      socialRunning: await makeRun({ conv: w.social, agent: w.x.id, owner: w.p.id, status: "running", lane: "others", caller: w.v.id }),
      groupQueued: await makeRun({ conv: w.g, agent: w.x.id, owner: w.p.id, status: "queued", lane: "others", caller: w.v.id }),
      proactiveQueued: await makeRun({ conv: await newGroup(w.v.id), agent: w.x.id, owner: w.p.id, status: "queued", lane: "proactive", caller: w.p.id }),
    };
    const memory = (await db.query<{ id: string }>(`insert into agent_runs (purpose, owner_id, status, started_at, caller_id, lane) values ('memory', $1, 'running', now(), $1, 'own') returning id`, [w.p.id])).rows[0]!.id;
    // A call of V's waiting for X in a group of its own.
    const waitIn = await newGroup(w.v.id);
    const seq = Number((await db.query<{ seq: string }>(`insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, 1, $2, 'text', '{"text":"hi"}'::jsonb) returning seq::text as seq`, [waitIn, w.v.id])).rows[0]!.seq);
    await makeRun({ conv: waitIn, agent: w.x.id, owner: w.p.id, status: "running", lane: "others", caller: w.v.id });
    await db.query(`insert into deferred_calls (agent_id, conversation_id, message_seq, owner_id, lane, caller_id, triggered_by) values ($1, $2, $3, $4, 'others', $5, 'human')`, [w.x.id, waitIn, seq, w.p.id, w.v.id]);
    // A socket ticket P holds now.
    expect((await api(people, w.p, "POST", "/api/ws-ticket")).status).toBe(200);
    expect(await reach(db, w.v.id, w.x.id, "social", on)).toBe("ok");

    // Before confirming: 「会立刻结束：3 个正在进行的回复、2 个排队的回复、2 个进行中的托办」.
    const preview = await owner.b.call("GET", `/api/admin/people/${w.p.id}/disable-preview`);
    expect(preview).toMatchObject({ status: 200, json: { personId: w.p.id, disabled: false, running: 3, queued: 2, errands: 2 } });
    // A dry read: nothing changed.
    expect((await db.query("select disabled_at from principals where id = $1", [w.p.id])).rows[0].disabled_at).toBeNull();
    expect(await runOf(r.groupQueued)).toMatchObject({ status: "queued" });

    const done = await send(owner, "person.disable", { personId: w.p.id });
    expect(done.status).toBe(200);
    expect(done.json.receipt.result).toEqual({ personId: w.p.id, alreadyDisabled: false, ended: { running: 3, queued: 2, errands: 2 }, sessions: 1 });
    expect((await audit()).filter((a) => a.command === "person.disable")).toEqual([
      { command: "person.disable", outcome: "ok", target_ids: [`principal:${w.p.id}`], reason_category: "other", case_ref: "R-1208-1", fields: { alreadyDisabled: false, running: 3, queued: 2, errands: 2, sessions: 1 } },
    ]);
    expect((await db.query("select disabled_at is not null as d from principals where id = $1", [w.p.id])).rows[0]).toEqual({ d: true });

    // Session: P's session is gone; a sign-in with the right password makes none (B34 review B9) and says why — the sign-in's line.
    expect((await api(people, w.p, "GET", "/api/me")).status).toBe(401);
    expect((await api(people, w.p, "POST", "/api/ws-ticket")).status).toBe(401);
    const again = await signIn(people, w.p.email, w.p.password);
    expect(again.statusCode).toBe(401);
    expect(again.json()).toEqual({ error: "account_disabled" });
    expect(again.headers["set-cookie"] ?? []).toEqual([]);
    expect((await db.query(`select count(*)::int as n from "session" s join principals p on p.auth_user_id = s."userId" where p.id = $1`, [w.p.id])).rows[0].n).toBe(0);
    // A wrong password still reads as one: the refusal tells nothing to someone without it.
    expect((await signIn(people, w.p.email, `${w.p.password}x`)).json()).toEqual({ error: "invalid_email_or_password" });

    // Worker: every lane stopped — queued cancelled quietly, running marked as an ended access; the person's own call marked too.
    expect(await runOf(r.ownRunning)).toMatchObject({ status: "running", interrupted: "access_ended" });
    expect(await runOf(r.socialRunning)).toMatchObject({ status: "running", interrupted: "access_ended" });
    expect(await runOf(r.groupQueued)).toMatchObject({ status: "cancelled", error: null });
    expect(await runOf(r.proactiveQueued)).toMatchObject({ status: "cancelled", error: null });
    expect(await runOf(memory)).toMatchObject({ status: "running", interrupted: "access_ended" });
    expect((await db.query("select count(*)::int as n from deferred_calls where agent_id = $1", [w.x.id])).rows[0].n).toBe(0);
    // No Agent was paused or banned: a restore lifts nothing of an Agent's own.
    expect((await db.query("select paused, disabled_at from agents where principal_id = $1", [w.x.id])).rows[0]).toEqual({ paused: false, disabled_at: null });

    // Errands: both ended for cause `operator`, `ended_by` null; each owner reads 「这次托办已被管理员结束。」 (the open one after commit).
    const errandOf = async (id: string) => (await db.query("select state, end_reason, end_cause, ended_by from errands where id = $1", [id])).rows[0];
    expect(await errandOf(asked.errand.id)).toEqual({ state: "ended", end_reason: "unavailable", end_cause: "operator", ended_by: null });
    await until(async () => (await errandOf(asks.errand.id)).state === "ended");
    expect(await errandOf(asks.errand.id)).toEqual({ state: "ended", end_reason: "unavailable", end_cause: "operator", ended_by: null });
    expect(await linesOf(asked.errand.id)).toContainEqual({ owner_id: b.id, code: "ended_operator" });
    expect(await linesOf(asks.errand.id)).toContainEqual({ owner_id: w.p.id, code: "ended_operator" });
    for (const l of [...(await linesOf(asked.errand.id)), ...(await linesOf(asks.errand.id))]) expect(l.code).toBe("ended_operator");

    // Visibility: X is not there to anyone but its owner — social, group, discovery.
    expect(await reach(db, w.v.id, w.x.id, "social", on)).toBe("gone");
    expect(await reach(db, w.v.id, w.x.id, "group", on)).toBe("gone");
    expect(await discoverable(db, w.x.id, w.stranger.id, on)).toBe(false);

    // One neutral mail, no reason.
    const mails = (await db.query("select kind, subject, body from mail_outbox where recipient = $1 and kind = 'account_disabled'", [w.p.email])).rows;
    expect(mails).toEqual([{ kind: "account_disabled", subject: "你的 Haiyo 账号已被停用", body: "你的 Haiyo 账号已被停用。如果你觉得是误会，请回复这封邮件。" }]);
  }, 120_000);

  it("admission: a reply of a disabled person's Agent that the disable did not end (made as it committed) ends before any call, as an ended access, nothing held", async () => {
    const w = await world();
    expect((await api(people, w.p, "POST", `/api/conversations/${w.x.conversationId}/messages`, { text: "在吗", clientTxn: `ad${w.tag}` })).status).toBe(201);
    const late = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 and status = 'queued'", [w.x.id])).rows[0]!.id;
    // The disable as admission meets it (the command's stop of this run is the other boundary, tested above).
    await db.query("update principals set disabled_at = now() where id = $1", [w.p.id]);
    // (Nothing is scripted: a call made would find no answer and fail, and be counted.)
    const calls = gateway.calls.length;
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
    expect(await runOf(late)).toMatchObject({ status: "cancelled", error: null, interrupted: "access_ended" });
    expect((await db.query("select source, hold_micro::text as hold from agent_runs where id = $1", [late])).rows[0]).toEqual({ source: null, hold: "0" });
  }, 120_000);

  it("a reply running in this process when the disable commits stops at once: its call is abandoned and nothing is posted", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    /** `p`, or a failure naming the step that did not finish within 20 s. */
    const within = <T>(p: Promise<T>, step: string): Promise<T> =>
      Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`did not finish: ${step}`)), 20_000))]);
    const hold = gateway.hang();
    try {
      expect((await api(people, w.p, "POST", `/api/conversations/${w.x.conversationId}/messages`, { text: "在吗", clientTxn: `hg${w.tag}` })).status).toBe(201);
      const running = app.agentWorker.runOnce();
      const call = await within(hold.reached, "the call reached the model");
      expect((await within(send(owner, "person.disable", { personId: w.p.id }), "the disable")).status).toBe(200);
      expect(await within(running, "the run ended")).toBe(true);
      expect(call.signal?.aborted).toBe(true);
      const runs = (await db.query("select status, interrupted from agent_runs where agent_id = $1", [w.x.id])).rows;
      expect(runs).toEqual([{ status: "cancelled", interrupted: "access_ended" }]);
      const said = (await db.query("select count(*)::int as n from messages where conversation_id = $1 and sender_id = $2", [w.x.conversationId, w.x.id])).rows[0].n;
      expect(said).toBe(0);
    } finally {
      hold.release();
    }
  }, 120_000);

  it("refusals: no such principal 404, an Agent 400 not_a_person, a second disable changes nothing and mails nothing; the preview's own refusals", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    expect(await send(owner, "person.disable", { personId: randomUUID() })).toMatchObject({ status: 404, json: { error: "not_found" } });
    expect(await send(owner, "person.disable", { personId: w.x.id })).toMatchObject({ status: 400, json: { error: "not_a_person" } });
    expect((await db.query("select count(*)::int as n from principals where disabled_at is not null")).rows[0].n).toBe(0);
    expect((await send(owner, "person.disable", { personId: w.p.id })).status).toBe(200);
    const second = await send(owner, "person.disable", { personId: w.p.id });
    expect(second.json.receipt.result).toMatchObject({ alreadyDisabled: true, ended: { running: 0, queued: 0, errands: 0 }, sessions: 0 });
    expect((await db.query("select count(*)::int as n from mail_outbox where kind = 'account_disabled'")).rows[0].n).toBe(1);
    expect((await owner.b.call("GET", `/api/admin/people/${w.p.id}/disable-preview`)).json).toMatchObject({ disabled: true, running: 0, queued: 0, errands: 0 });
    expect((await owner.b.call("GET", `/api/admin/people/${w.x.id}/disable-preview`)).status).toBe(404);
    expect((await owner.b.call("GET", `/api/admin/people/${randomUUID()}/disable-preview`)).status).toBe(404);
    // A role without the permission reads nothing and does nothing.
    await db.query("update operators set role = 'support' where id = $1", [owner.operatorId]);
    expect((await owner.b.call("GET", `/api/admin/people/${w.p.id}/disable-preview`)).status).toBe(403);
    expect(await send(owner, "person.restore", { personId: w.p.id })).toMatchObject({ status: 403, json: { error: "forbidden" } });
    // A people's session never reaches it (another host, another login).
    expect((await api(people, w.v, "GET", `/api/admin/people/${w.p.id}/disable-preview`)).status).toBe(404);
  }, 120_000);
});

describe("person.disable and a reply settling meanwhile (B34 review B8)", () => {
  it("a reply holding its Agent's lock that then takes its usage row's key-share lock on the owner finishes, and the disable then goes through: no deadlock", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const hasLock = new Promise<void>((r) => (locked = r));
    // The settling reply: its Agent's row (as runs.ts / port-impl.ts hold it), then the owner's row as usage_records' foreign key takes it.
    const settling = db.tx(async (t) => {
      await t.query("select 1 from agents where principal_id = $1 for update", [w.x.id]);
      locked();
      await gate;
      await t.query("select 1 from principals where id = $1 for key share", [w.p.id]);
      return "settled";
    });
    await hasLock;
    const disabling = send(owner, "person.disable", { personId: w.p.id });
    // The disable has the person's row and waits for the Agent's.
    await until(async () => (await db.query("select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%for no key update of a%'")).rows[0].n > 0);
    release();
    expect(await settling).toBe("settled");
    expect((await disabling).status).toBe(200);
  }, 120_000);
});

describe("person.disable and the person's external Agents (B34 review B1)", () => {
  it("after the disable commits, the hub ends the person's connector work: disableOwner is asked with the person", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const asked: string[] = [];
    const fake = { online: () => false, cancel: () => {}, revoke: async () => {}, wake: () => {}, disableOwner: async (id: string) => void asked.push(id) };
    setHubControl(fake);
    try {
      expect((await send(owner, "person.disable", { personId: w.p.id })).status).toBe(200);
      await until(async () => asked.length > 0);
      expect(asked).toEqual([w.p.id]);
    } finally {
      setHubControl(null, fake);
    }
  }, 120_000);
});

describe("person.restore", () => {
  it("lifts the person's disable alone: they sign in again and their Agent is reachable; an Agent's own ban stays, and nothing that was ended resumes", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const second = (await mustCreateAgent(people, w.p, { handle: `dw${w.tag}` })) as { id: string };
    await db.query("update agents set disabled_at = now() where principal_id = $1", [second.id]);
    const queued = await makeRun({ conv: w.g, agent: w.x.id, owner: w.p.id, status: "queued", lane: "others", caller: w.v.id });
    expect((await send(owner, "person.disable", { personId: w.p.id })).status).toBe(200);
    expect(await runOf(queued)).toMatchObject({ status: "cancelled" });
    // A session row made while P was disabled (a sign-in that raced the disable's commit, B34 review B9) is no way back in after the restore.
    const raced = randomUUID();
    await db.query(
      `insert into "session" (id, token, "userId", "expiresAt", "updatedAt") select $1, $2, auth_user_id, now() + interval '1 day', now() from principals where id = $3`,
      [raced, `tok-${raced}`, w.p.id],
    );

    const back = await send(owner, "person.restore", { personId: w.p.id });
    expect(back).toMatchObject({ status: 200, json: { receipt: { result: { personId: w.p.id, wasDisabled: true } } } });
    expect((await db.query("select disabled_at from principals where id = $1", [w.p.id])).rows[0].disabled_at).toBeNull();
    expect((await db.query(`select count(*)::int as n from "session" where id = $1`, [raced])).rows[0].n).toBe(0);
    expect((await db.query("select disabled_at is not null as d from agents where principal_id = $1", [second.id])).rows[0]).toEqual({ d: true });
    expect(await runOf(queued)).toMatchObject({ status: "cancelled" });
    expect(await reach(db, w.v.id, w.x.id, "social", on)).toBe("ok");
    expect(await reach(db, w.v.id, second.id, "social", on)).toBe("gone");
    const signedIn = await signIn(people, w.p.email, w.p.password);
    expect((await api(people, { cookie: cookieHeaderFrom(signedIn.headers["set-cookie"]) }, "GET", "/api/me")).status).toBe(200);
    // One mail says that it can be used again, as one said that it was stopped.
    const mails = async () => (await db.query("select kind, subject, body from mail_outbox where recipient = $1 and kind = 'account_restored'", [w.p.email])).rows;
    const mail = { kind: "account_restored", subject: "你的 Haiyo 账号已恢复", body: "你的 Haiyo 账号已恢复，重新登录后就可以继续使用。如有疑问，请回复这封邮件。" };
    expect(await mails()).toEqual([mail]);
    // Again: nothing to lift, said so, and no second mail.
    const again = await send(owner, "person.restore", { personId: w.p.id });
    expect(again.json.receipt.result).toEqual({ personId: w.p.id, wasDisabled: false });
    expect(await mails()).toEqual([mail]);
  }, 120_000);
});

describe("a disable and a restore are told to whoever has a chat with the person or their Agent", () => {
  it("the visitor's chat with X and the friends' direct chats changed, once for each; no group, and not the person", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const direct = async (who: string) =>
      (await db.query<{ id: string }>(`select c.id from conversations c join memberships m on m.conversation_id = c.id join memberships o on o.conversation_id = c.id where c.type = 'direct' and m.principal_id = $1 and o.principal_id = $2`, [w.p.id, who])).rows[0]!.id;
    const chats = [[w.social, [w.v.id]], [await direct(w.v.id), [w.v.id]], [await direct(w.stranger.id), [w.stranger.id]]].sort();
    const told: Array<[string, string[]]> = [];
    const stop = app.deps.conversations.onMembershipChanged((id, people) => void told.push([id, people]));
    try {
      expect((await send(owner, "person.disable", { personId: w.p.id })).status).toBe(200);
      await until(async () => told.length > 0);
      expect(told.splice(0).sort()).toEqual(chats);
      expect((await send(owner, "person.restore", { personId: w.p.id })).status).toBe(200);
      await until(async () => told.length > 0);
      expect(told.splice(0).sort()).toEqual(chats);
      // Restored again: nothing changed.
      expect((await send(owner, "person.restore", { personId: w.p.id })).status).toBe(200);
      expect(told).toEqual([]);
    } finally {
      stop();
    }
  }, 120_000);
});

describe("person.disable and the finals of an errand it ends (B34 re-review R1)", () => {
  it("the asker disabled on an opened cross-owner thread: the other owner's Agent still writes its final for its own owner, then 「这次托办已被管理员结束。」; the disabled side gets nothing", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const q = await signUp(people, `dq${w.tag}`);
    const y = (await mustCreateAgent(people, q, { handle: `dr${w.tag}`, model: FAST, persona: "简短地回答。" })) as { id: string };
    // P's X asked Q's Y; the thread opened and each side spoke once.
    const s = await seedErrand(people, { a: w.p, b: q, x: w.x.id, y: y.id, state: "open" });
    await db.tx(async (t) => {
      await lockConversation(t, s.s!);
      await insertMessage(t, s.s!, w.x.id, "text", { text: "想商量一下周六的事。" }, `errand:${s.errand.id}:opening`);
      await insertMessage(t, s.s!, y.id, "text", { text: "周六下午可以。" }, `r1-${w.tag}`);
    });
    await db.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, next_side = null where id = $1", [s.errand.id]);

    expect((await send(owner, "person.disable", { personId: w.p.id })).status).toBe(200);
    const reportRuns = async () =>
      (await db.query<{ agent_id: string; status: string; caller_id: string }>("select agent_id, status, caller_id from agent_runs where errand_id = $1 and errand_step = 'report' order by agent_id", [s.errand.id])).rows;
    // The ending (after commit) owes both finals and queues them: Y's for Q is a run asked by P's side (lane `others`, caller P).
    await until(async () => (await reportRuns()).some((r) => r.agent_id === y.id));
    expect((await reportRuns()).find((r) => r.agent_id === y.id)).toMatchObject({ caller_id: w.p.id });

    // (One answer scripted: X's final, were it called, would take it and leave Y's to fail.)
    gateway.reply("Y 的总结：约在周六下午。");
    const calls = gateway.calls.length;
    for (let i = 0; i < 6 && (await app.agentWorker.runOnce()); i++);
    expect(gateway.calls.length - calls).toBe(1);
    expect((await db.query("select side, kind, text from errand_reports where errand_id = $1", [s.errand.id])).rows).toEqual([{ side: "target", kind: "final", text: "Y 的总结：约在周六下午。" }]);
    const after = await reportRuns();
    expect(after.find((r) => r.agent_id === y.id)).toMatchObject({ status: "done" });
    for (const r of after.filter((x) => x.agent_id === w.x.id)) expect(r.status).toBe("cancelled");
    // Q reads no "no summary" line: the one line of Q's is the ending's.
    const lines = await linesOf(s.errand.id);
    expect(lines.filter((l) => l.owner_id === q.id)).toEqual([{ owner_id: q.id, code: "ended_operator" }]);
  }, 120_000);
});

// Last in the file: its scripted first round ends in a tool call that no second call answers (the round check stops it), and the scripted
// gateway then refuses any later call that offers tools until one that offers none resets it (helpers/models.ts `stepsProblem`).
describe("person.disable: the worker's round check", () => {
  it("the worker's round check: a reply whose owner is disabled while its first round runs makes no second call", async () => {
    const w = await world();
    // The first call's stream sets the disable before it answers (deterministic: no race with the tool round).
    const original = gateway.stream.bind(gateway);
    let first = true;
    gateway.stream = (call: ModelCall) => {
      if (!first) return original(call);
      first = false;
      return (async function* () {
        await db.query("update principals set disabled_at = now() where id = $1", [w.p.id]);
        yield* original(call);
      })();
    };
    try {
      // (Only the first round is scripted: a second call would find no answer and fail, and be counted.)
      gateway.callTools([{ name: "search_messages", input: { query: "川菜馆" } }]);
      expect((await api(people, w.p, "POST", `/api/conversations/${w.x.conversationId}/messages`, { text: "上次说的川菜馆？", clientTxn: `rc${w.tag}` })).status).toBe(201);
      const before = gateway.calls.length;
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(gateway.calls.length - before).toBe(1);
      const runs = (await db.query("select status from agent_runs where agent_id = $1", [w.x.id])).rows;
      expect(runs).toEqual([{ status: "cancelled" }]);
    } finally {
      gateway.stream = original;
    }
  }, 120_000);
});
