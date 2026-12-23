import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { changeOperator } from "../src/admin/operators.ts";
import { keptResetLink, RESET_LINKS } from "../src/auth/reset-links.ts";
import { useApp } from "./helpers/harness.ts";
import { someoneWaits } from "./helpers/locks.ts";
import { ADMIN_ENV, ADMIN_ORIGIN, Browser, OWNER_EMAIL, OWNER_PASSWORD, clearOperators, enrolOperator, enrolledOwner, setupToken } from "./helpers/operators.ts";
import { totpCode } from "./helpers/totp.ts";

const lines: string[] = [];
const { app, db } = useApp({ agentWorker: false, env: ADMIN_ENV, logStream: { write: (l: string) => void lines.push(l) } });
const email = "second@example.test";
const name = "operator-name-marker";
const invite = { email: "  SECOND@Example.test ", name };
const url = "/api/admin/operators";
const post = (b: Browser, action: string, input: object, operationId = randomUUID()) =>
  b.call("POST", "/api/admin/commands/operator." + action, { operationId, input, reasonCategory: "other" });
const setPassword = (token: string) => new Browser(() => app).call("POST", "/api/admin/auth/reset-password", { token, newPassword: OWNER_PASSWORD });
const countMail = async () => (await db.query("select id from mail_outbox")).rowCount;
const state = async (b: Browser) => (await b.call("GET", url)).json.operators[1].state;

beforeEach(async () => {
  lines.length = 0;
  await clearOperators(db);
});

async function pair() {
  const first = await enrolledOwner(app, db);
  const added = await post(first.b, "add", invite);
  expect(added.status).toBe(200);
  const second = await enrolOperator(app, db, added.json.receipt.result.operatorId, email);
  return { first, second };
}

it("setting up another operator ends this browser's session only on success", async () => {
  const { b } = await enrolledOwner(app, db);
  expect((await post(b, "add", invite)).status).toBe(200);
  const reset = (token: string) => b.call("POST", "/api/admin/auth/reset-password", { token, newPassword: OWNER_PASSWORD });
  expect((await reset("expired")).status).toBe(400);
  expect((await b.call("GET", url)).status).toBe(200);
  const token = await setupToken(db, email);
  // A failed sign-out must roll back the password and leave the same link usable.
  await db.query("create table hold_session (id text references operator_auth.session(id))");
  try {
    await db.query("insert into hold_session select id from operator_auth.session");
    expect((await reset(token)).status).toBe(500);
    expect((await b.call("GET", url)).status).toBe(200);
    expect(await state(b)).toBe("pending");
  } finally {
    await db.query("drop table hold_session");
  }
  expect((await reset(token)).status).toBe(200);
  expect((await db.query("select 1 from operator_auth.session")).rowCount).toBe(0);
  expect((await b.call("GET", url)).status).toBe(401);
});

it("an outbox rejection refuses the setup and leaves the old credentials intact", async () => {
  const { first, second } = await pair();
  const before = await countMail();
  await db.query("alter table mail_outbox add constraint reject_setup check (kind <> 'operator_setup') not valid");
  try {
    for (const result of [
      await post(first.b, "reset", { operatorId: second.operatorId }),
      await post(first.b, "add", { email: "third@example.test", name }),
    ]) {
      expect(result.status).toBe(429);
      expect(result.json.error).toBe("setup_mail_not_queued");
    }
    expect((await second.b.call("GET", url)).status).toBe(200);
    expect((await db.query("select 1 from operators")).rowCount).toBe(2);
    expect((await db.query(`select 1 from operator_auth.verification where ${RESET_LINKS}`)).rowCount).toBe(0);
    expect(await countMail()).toBe(before);
  } finally {
    await db.query("alter table mail_outbox drop constraint reject_setup");
  }
});

it("lists only the declared fields and mails each committed change once, with the two addresses only in the notice", async () => {
  const { b, operatorId: me } = await enrolledOwner(app, db);
  async function change(action: string, input: object, phrase: string, recipients = [OWNER_EMAIL]) {
    const operationId = randomUUID();
    const answer = await post(b, action, input, operationId);
    expect(answer.status).toBe(200);
    const { receipt } = answer.json;
    const { operatorId } = receipt.result;
    const rows = (await db.query("select actor, target_ids, fields from admin_audit where operation_id = $1 and outcome = 'ok'", [operationId])).rows;
    expect(rows).toMatchObject([{ actor: me, target_ids: ["operator:" + operatorId] }]);
    const notices = (await db.query<{ recipient: string; body: string }>(
      "select recipient, body from mail_outbox where kind = 'operator_action' and strpos(body, $1) > 0 order by recipient",
      ["操作编号：" + receipt.auditId + "\n"],
    )).rows;
    expect(notices.map(m => m.recipient).join() === recipients.join()).toBe(true);
    for (const m of notices) {
      expect([phrase, "操作人：" + OWNER_EMAIL, email].every(s => m.body.includes(s))).toBe(true);
      expect(m.body.includes(name) || m.body.includes("token=")).toBe(false);
    }
    const count = await countMail();
    const replay = await post(b, action, input, operationId);
    expect(replay.json.replayed).toBe(true);
    expect(replay.json.receipt).toEqual(receipt);
    expect(await countMail()).toBe(count);
    const recorded = JSON.stringify([rows, answer.json, replay.json, lines]).toLowerCase();
    expect([name, email, OWNER_EMAIL, "token=", "/setup-password"].some(s => recorded.includes(s))).toBe(false);
    return operatorId as string;
  }
  const operatorId = await change("add", invite, "新增了一位管理员");
  const res = await app.inject({ method: "GET", url, headers: { host: new URL(ADMIN_ORIGIN).host, cookie: b.cookie } });
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.json().operators).toEqual([
    { id: me, name: "所有者", email: OWNER_EMAIL, state: "active", me: true, addedAt: expect.any(String) },
    { id: operatorId, name, email, state: "pending", me: false, addedAt: expect.any(String) },
  ]);
  expect((await db.query("select kind from mail_outbox where recipient = $1", [email])).rows).toEqual([{ kind: "operator_setup" }]);
  const second = await enrolOperator(app, db, operatorId, email);
  expect(await state(b)).toBe("active");
  await change("disable", { operatorId }, "一位管理员被停用");
  expect((await second.b.call("GET", "/api/admin/me")).status).toBe(401);
  expect(await state(b)).toBe("disabled");
  await change("restore", { operatorId }, "一位管理员被恢复", [OWNER_EMAIL, email]);
  expect((await second.b.call("POST", "/api/admin/auth/sign-in/email", { email, password: OWNER_PASSWORD })).json.twoFactorRedirect).toBe(true);
  expect((await second.b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(second.uri) })).status).toBe(200);
  await change("reset", { operatorId }, "一位管理员被重置");
  expect((await second.b.call("GET", "/api/admin/me")).status).toBe(401);
  expect((await second.b.call("POST", "/api/admin/auth/sign-in/email", { email, password: OWNER_PASSWORD })).status).toBe(401);
  expect((await db.query('select 1 from operator_auth."twoFactor" f join operators o on o.login_id = f."userId" where o.id = $1', [operatorId])).rowCount).toBe(0);
  expect(await state(b)).toBe("pending");
  expect((await db.query("select kind from mail_outbox where recipient = $1 order by id desc limit 2", [email])).rows).toEqual([{ kind: "operator_notice" }, { kind: "operator_setup" }]);
  const token = await setupToken(db, email);
  expect(lines.join("").includes(token)).toBe(false);
  expect((await setPassword(token)).status).toBe(200);
});

it("voids unused links, refuses setup while disabled, restores without mail to the invitee and lets an owner resend", async () => {
  const { b } = await enrolledOwner(app, db);
  const { operatorId } = (await post(b, "add", invite)).json.receipt.result;
  const old = await setupToken(db, email);
  expect((await post(b, "disable", { operatorId })).status).toBe(200);
  expect(await state(b)).toBe("disabled");
  expect((await post(b, "reset", { operatorId })).json.error).toBe("operator_disabled");
  // Even a verification issued independently of the disable must not set a password.
  await app.operatorAuth!.auth.api.requestPasswordReset({ body: { email } });
  expect((await setPassword(await setupToken(db, email))).status).toBe(400);
  for (const action of ["disable", "restore"]) {
    if (action === "restore") expect((await post(b, action, { operatorId })).status).toBe(200);
    const before = await countMail();
    expect((await post(b, action, { operatorId })).json.receipt.result.unchanged).toBe(true);
    expect(await countMail()).toBe(before);
  }
  expect((await db.query("select 1 from mail_outbox where recipient = $1", [email])).rowCount).toBe(2);
  expect((await setPassword(old)).status).toBe(400);
  expect(await state(b)).toBe("pending");
  expect((await post(b, "reset", { operatorId })).status).toBe(200);
  expect((await setPassword(await setupToken(db, email))).status).toBe(200);
});

it("a setup link is kept as a hash, and what stands in the table is no link", async () => {
  const { b } = await enrolledOwner(app, db);
  expect((await post(b, "add", invite)).status).toBe(200);
  const token = await setupToken(db, email);
  const { rows } = await db.query<{ identifier: string }>(`select identifier from operator_auth.verification where ${RESET_LINKS}`);
  expect(rows).toEqual([{ identifier: keptResetLink(token) }]);
  for (const tried of [rows[0]!.identifier, rows[0]!.identifier.split(":")[1]!]) expect((await setPassword(tried)).status).toBe(400);
  expect((await setPassword(token)).status).toBe(200);
});

it("a resend replaces the pending link without sending any other mail to an unconfirmed address", async () => {
  const { b } = await enrolledOwner(app, db);
  const { operatorId } = (await post(b, "add", invite)).json.receipt.result;
  const old = await setupToken(db, email);
  expect((await post(b, "reset", { operatorId })).status).toBe(200);
  const mails = await db.query("select kind from mail_outbox where recipient = $1 order by id", [email]);
  expect(mails.rows).toEqual([{ kind: "operator_setup" }, { kind: "operator_setup" }]);
  expect((await setPassword(old)).status).toBe(400);
  expect((await setPassword(await setupToken(db, email))).status).toBe(200);
});

it("a resend asked for an invitation that was finished meanwhile changes nothing and says to refresh", async () => {
  const { b } = await enrolledOwner(app, db);
  const { operatorId } = (await post(b, "add", invite)).json.receipt.result;
  expect((await setPassword(await setupToken(db, email))).status).toBe(200);
  const before = await countMail();
  const stale = await post(b, "reset", { operatorId, pending: true });
  expect([stale.status, stale.json.error]).toEqual([409, "operator_changed"]);
  expect(await countMail()).toBe(before);
  expect(await state(b)).toBe("active");
  // The plain reset of the same operator is still what it always was.
  expect((await post(b, "reset", { operatorId })).status).toBe(200);
  expect(await state(b)).toBe("pending");
});

it("disabling and setting a password in parallel leave a disabled operator and no usable link", async () => {
  const { b } = await enrolledOwner(app, db);
  const { operatorId } = (await post(b, "add", invite)).json.receipt.result;
  const token = await setupToken(db, email);
  const [disable, setup] = await Promise.all([post(b, "disable", { operatorId }), setPassword(token)]);
  expect(disable.status).toBe(200);
  expect([200, 400]).toContain(setup.status);
  expect(await state(b)).toBe("disabled");
  expect((await post(b, "restore", { operatorId })).status).toBe(200);
  expect((await setPassword(token)).status).toBe(400);
  expect(await state(b)).toBe(setup.status === 200 ? "active" : "pending");
});

it("serializes duplicate adds, refuses self changes even with uppercase ids and checks permission on reads and commands", async () => {
  const { b, operatorId } = await enrolledOwner(app, db);
  const both = await Promise.all([post(b, "add", invite), post(b, "add", { email, name })]);
  expect(both.map(r => r.status).sort()).toEqual([200, 409]);
  expect(both.find(r => r.status === 409)?.json.error).toBe("operator_exists");
  for (const action of ["disable", "reset", "restore"]) {
    const own = await post(b, action, { operatorId: operatorId.toUpperCase() });
    expect(own.json).toMatchObject({ error: "own_account", message: "不能停用或重置你自己" });
    expect((await post(b, action, { operatorId: randomUUID() })).json.error).toBe("no_such_operator");
  }
  await db.query("update operators set role = 'support' where id = $1", [operatorId]);
  expect((await b.call("GET", url)).status).toBe(403);
  for (const action of ["disable", "restore", "reset", "add"]) expect((await post(b, action, action === "add" ? invite : { operatorId })).status).toBe(403);
});

// Hold the dispatcher's lock until both requests have passed HTTP authentication. PostgreSQL queues the exclusive writer first.
async function race(first: () => ReturnType<typeof post>, second: () => ReturnType<typeof post>, mixed = false) {
  const exclusive = "%pg_advisory_xact_lock(%admin:operators%";
  const shared = "%pg_advisory_xact_lock_shared(%admin:operators%";
  const requests = await db.tx(async t => {
    await t.query("select pg_advisory_xact_lock(hashtextextended('admin:operators', 0))");
    const a = first();
    await someoneWaits(db, [exclusive]);
    const b = second();
    await someoneWaits(db, [mixed ? shared : exclusive], mixed ? 1 : 2);
    return [a, b] as const;
  });
  return Promise.all(requests);
}

for (const action of ["disable", "reset"]) {
  it("leaves one signed-in owner after two owners try to " + action + " each other", async () => {
    const { first, second } = await pair();
    const [winner, loser] = await race(
      () => post(first.b, action, { operatorId: second.operatorId }),
      () => post(second.b, action, { operatorId: first.operatorId }),
    );
    expect(winner.status).toBe(200);
    expect(loser.status).toBe(401);
    expect(loser.json.error).toBe("unauthenticated");
    const sessions = await Promise.all([first.b.call("GET", url), second.b.call("GET", url)]);
    expect(sessions.map(r => r.status).sort()).toEqual([200, 401]);
    const active = sessions.find(r => r.status === 200)?.json.operators.filter((o: { state: string }) => o.state === "active");
    expect(active).toMatchObject([{ me: true }]);
    if (action === "disable") await expect(db.tx(t => changeOperator(t, active[0].id, { disabled: true }, "maintenance"))).rejects.toMatchObject({ code: "last_owner" });
  });
}

it("a command waiting behind a disable rechecks the session before creating an invite", async () => {
  const { first, second } = await pair();
  const [disable, create] = await race(
    () => post(first.b, "disable", { operatorId: second.operatorId }),
    () => second.b.call("POST", "/api/admin/commands/invite.create", {
      operationId: randomUUID(), input: { uses: 1, ttlHours: 1 }, reasonCategory: "trial",
    }),
    true,
  );
  expect(disable.status).toBe(200);
  expect(create.status).toBe(401);
  expect(create.json.error).toBe("unauthenticated");
  expect((await db.query("select 1 from invites")).rowCount).toBe(0);
});

it("rolls back the login and setup mail with a failed receipt, then accepts the same request", async () => {
  const { b } = await enrolledOwner(app, db);
  const op = randomUUID();
  const count = await countMail();
  await db.query("alter table admin_operations add constraint reject_receipt check (receipt is null)");
  try {
    expect((await post(b, "add", invite, op)).status).toBe(500);
  } finally {
    await db.query("alter table admin_operations drop constraint reject_receipt");
  }
  expect(await countMail()).toBe(count);
  expect((await db.query('select 1 from operator_auth."user" where email = $1', [email])).rowCount).toBe(0);
  expect((await db.query(`select 1 from operator_auth.verification where ${RESET_LINKS}`)).rowCount).toBe(0);
  expect((await db.query("select 1 from admin_operations where id = $1", [op])).rowCount).toBe(0);
  expect((await post(b, "add", invite, op)).status).toBe(200);
});

it("requires a queued setup mail but keeps the effect when either informational notice fails", async () => {
  const { first, second } = await pair();
  const policy = app.operatorAuth!.mailPolicy;
  const original = { ...policy };
  const reset = () => post(first.b, "reset", { operatorId: second.operatorId });
  try {
    Object.assign(policy, { deliver: true, perAddressHour: 1 });
    expect((await reset()).json.error).toBe("setup_mail_not_queued");
    expect((await second.b.call("GET", url)).status).toBe(200);
  } finally {
    Object.assign(policy, original);
  }
  await db.query("alter table mail_outbox add constraint reject_notices check (kind not in ('operator_notice', 'operator_action')) not valid");
  try {
    expect((await reset()).status).toBe(200);
    expect((await setPassword(await setupToken(db, email))).status).toBe(200);
  } finally {
    await db.query("alter table mail_outbox drop constraint reject_notices");
  }
});
