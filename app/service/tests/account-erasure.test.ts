import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ERASED_NAME, ERASURE_LIST_KEY, eraseAccount, eraseDue, readErasureList, reapplyErasureList, recordErasure } from "../src/accounts/erase.ts";
import type { BlobStore } from "../src/attachments/blob.ts";
import { handleHash } from "../src/principals/store.ts";
import { DELETION_GRACE_DAYS } from "../src/accounts/withdraw.ts";
import { setCeiling } from "../src/admin/ceilings.ts";
import { buildApp } from "../src/app.ts";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { holding } from "./helpers/holding.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, makePerson } from "./helpers/operators.ts";
import { loseKey } from "./helpers/unopened.ts";

/**
 * The erasure of a deleted account, against the independent review of 2026-12-16 (its nine findings) and the owner's rulings on it: the
 * erasure completes whatever the person did; everything they owned goes, the notices and files of chats only they and their Agents were in
 * included; nothing of them stays in plain text in the back office's receipts; it re-checks under the person's lock, and a sign-in after the
 * 14 days no longer cancels; and the list of erased accounts lives outside the database too, so a restored backup cannot lose it.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-erasure-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const blobs = fsBlobStore(dir);
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ...ADMIN_ENV }, { social: { enabled: true }, friends: { groups: true }, legal: { required: false } }),
  blobs,
  agentWorker: false,
});
/** The app as the people's helpers reach it: on the user host (the admin host answers only the back office). */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});
beforeEach(async () => {
  await clearOperators(db);
});

const deps = () => ({ db, blobs, conversations: app.deps.conversations, log: app.log, config: app.deps.config });
let n = 0;
const person = () => signUp(people, `er${++n}${Math.random().toString(36).slice(2, 6)}`);
const del = (who: Actor) => api(people, who, "POST", "/api/me/delete", { password: who.password });
/** The 14 days over: the request moved back in time (the sweep not yet run). */
const due = (id: string) => db.query(`update principals set deletion_requested_at = now() - make_interval(days => $2 + 1) where id = $1`, [id, DELETION_GRACE_DAYS]);
const erased = async (id: string) => (await db.query<{ e: boolean }>("select erased_at is not null as e from principals where id = $1", [id])).rows[0]!.e;
/** A message written straight into a conversation (as a reply or a notice would be): its seq. */
async function put(conversationId: string, senderId: string | null, kind: "text" | "system", body: Record<string, unknown>): Promise<{ id: string; seq: number }> {
  const { rows } = await db.query<{ id: string; seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, $3, $4::jsonb from c returning id, seq::text`,
    [conversationId, senderId, kind, JSON.stringify(body)],
  );
  return { id: rows[0]!.id, seq: Number(rows[0]!.seq) };
}

describe("the erasure completes whatever the person did", () => {
  it("erasing a personal account leaves operator actions and alert keys at the same address", async () => {
    const p = await person();
    await db.query(
      `insert into mail_outbox (recipient, kind, subject, body, deliver, status, notice_key)
       values (upper($1), 'site_alert', 's', 'b', false, 'queued', 'spend:2026-12-18:80'),
              ($1, 'operator_action', 's', 'b', false, 'queued', null),
              ($1, 'verify_email', 's', 'b', false, 'queued', null)`,
      [p.email],
    );
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    expect(await erased(p.id)).toBe(true);
    expect((await db.query("select kind, notice_key from mail_outbox where lower(recipient) = lower($1) order by kind", [p.email])).rows).toEqual([
      { kind: "account_erased", notice_key: null },
      { kind: "operator_action", notice_key: null },
      { kind: "site_alert", notice_key: "spend:2026-12-18:80" },
    ]);
  });

  it("an errand report of their Agent on record (BLOCK 1): erased, the report's record kept as it was", async () => {
    const p = await person();
    const s = await seedErrand(people as never, { a: p, state: "ended" });
    const run = (await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, lane, caller_id, errand_id, errand_step, errand_report)
       values ('reply', $1, $2, $3, 'done', 0, 'agent', 'others', $3, $4, 'report', 'final') returning id`,
      [s.own, s.x, p.id, s.errand.id],
    )).rows[0]!.id;
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    expect(await erased(p.id)).toBe(true);
    expect((await db.query("select errand_step, errand_report from agent_runs where id = $1", [run])).rows[0]).toEqual({ errand_step: "report", errand_report: "final" });
  });

  it("a back-office operator's linked personal account (BLOCK 2): erased, the link gone in a valid state, the operator still there; the receipts keep ids, never the handle or e-mail (BLOCK 5)", async () => {
    const o = await enrolledOwner(app, db);
    const me = await makePerson(db, `me_${randomUUID().slice(0, 6)}`);
    await db.query("update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1", [o.operatorId, me.id]);
    await setCeiling(db, "owner", 10_000n * 1_000_000n);
    const p = await person();
    const b = { operationId: randomUUID(), input: { principalId: p.id, points: "5" }, reasonCategory: "trial", caseRef: "R-1216-9" };
    expect((await o.b.call("POST", "/api/admin/commands/account.grant", b)).status).toBe(200);
    const receipts = async () => (await db.query<{ r: string }>("select receipt::text as r from admin_operations where receipt is not null")).rows.map((r) => r.r).join("\n");
    expect(await receipts()).toContain(p.handle);
    // The operator's own personal account is the one leaving now.
    await db.query("update operators set linked_principal_id = $2 where id = $1", [o.operatorId, p.id]);
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    expect(await erased(p.id)).toBe(true);
    expect((await db.query("select linked_principal_id, link_confirmed_at, disabled_at from operators where id = $1", [o.operatorId])).rows[0]).toEqual({
      linked_principal_id: null,
      link_confirmed_at: null,
      disabled_at: null,
    });
    const after = await receipts();
    for (const plain of [p.handle, p.email]) expect([plain, after.includes(plain)]).toEqual([plain, false]);
    expect(after).toContain(p.id);
    // A handle goes only as a whole token: an address that merely ends in it stays intact.
    const other = `someone@${p.handle}.com`;
    const { scrubReceiptValue } = await import("../src/accounts/erase.ts");
    expect(scrubReceiptValue(`${other} · @${p.handle} 现在有 5 点 · @${p.handle}x`, { handles: [p.handle], names: [], email: null })).toBe(
      `${other} · @${ERASED_NAME} 现在有 5 点 · @${p.handle}x`,
    );
  });
});

it("a receipt of which a part did not open keeps its ids and loses that part: it may be about them", async () => {
  const o = await enrolledOwner(app, db);
  await db.query("update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1", [o.operatorId, (await makePerson(db, `me_${randomUUID().slice(0, 6)}`)).id]);
  await setCeiling(db, "owner", 10_000n * 1_000_000n);
  const [p, other] = [await person(), await person()];
  const granted = async (id: string) => {
    const b = { operationId: randomUUID(), input: { principalId: id, points: "5" }, reasonCategory: "trial", caseRef: "R-1224-1" };
    expect((await o.b.call("POST", "/api/admin/commands/account.grant", b)).status).toBe(200);
    return b.operationId;
  };
  const [lost, read, theirs] = [await granted(p.id), await granted(p.id), await granted(other.id)];
  const back = await loseKey(db, "admin_operations.receipt", "id = any($1::uuid[])", [[lost, theirs]]);
  expect((await del(p)).status).toBe(200);
  await due(p.id);
  await eraseDue(deps());
  expect(await erased(p.id)).toBe(true);
  await expect(back()).resolves.toBeUndefined();
  const receipt = async (id: string) => (await db.query<{ r: string }>("select receipt::text as r from admin_operations where id = $1", [id])).rows[0]!.r;
  for (const id of [lost, read]) expect([(await receipt(id)).includes(p.id), (await receipt(id)).includes(p.handle)]).toEqual([true, false]);
  expect((await receipt(theirs)).includes(other.handle)).toBe(false);
});

describe("everything they owned goes", () => {
  it("a change of their sign-in e-mail, with the address they left and the link back to it", async () => {
    const p = await person();
    const link = `reset-password:${randomUUID()}`;
    await db.query(`insert into verification (id, identifier, value, "expiresAt") select gen_random_uuid()::text, $2, auth_user_id, now() + interval '7 days' from principals where id = $1`, [p.id, link]);
    await db.query("insert into email_changes (principal_id, old_email, new_email, changed_at, undo_link) values ($1, 'left@example.test', $2, now(), $3)", [p.id, p.email, link]);
    await db.query("insert into email_changes (principal_id, new_email, code_hash, code_until) values ($1, 'next@example.test', 'a hash', now() + interval '10 minutes')", [p.id]);
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    expect(await erased(p.id)).toBe(true);
    expect((await db.query("select 1 from email_changes")).rowCount).toBe(0);
    expect((await db.query("select 1 from verification where identifier = $1", [link])).rowCount).toBe(0);
  });

  it("their Agent's chat to the last notice (the vault's lines in it: BLOCK 3), and a group only they and their Agents were in, its files held for the sweep (BLOCK 4)", async () => {
    const p = await person();
    const x = (await mustCreateAgent(people, p)) as { id: string; conversationId: string };
    const y = (await mustCreateAgent(people, p)) as { id: string; conversationId: string };
    await put(x.conversationId, x.id, "system", { event: "memory_changed", actorId: x.id, lines: ["VAULT_CANARY 保险箱里的一行"], vaultLines: [true], text: "VAULT_CANARY" });
    const made = await api(people, p, "POST", "/api/conversations", { title: "只有我的 Agent", memberIds: [], agentIds: [x.id, y.id] });
    expect(made.status).toBe(201);
    const solo = made.json.id as string;
    const drawn = await put(solo, x.id, "text", { text: "SOLO_CANARY 画好了" });
    const key = `att-${randomUUID()}`;
    await blobs.put(key, Buffer.from("png"));
    await db.query(
      "insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline, message_id) values ($1, $2, $3, 'a.png', 3, 'image/png', true, $4)",
      [solo, x.id, key, drawn.id],
    );
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    expect(await erased(p.id)).toBe(true);
    for (const canary of ["VAULT_CANARY", "SOLO_CANARY"]) {
      expect([canary, await holding(db, canary, "select body as words from messages")]).toEqual([canary, 0]);
    }
    expect((await db.query("select count(*)::int as n from attachments where conversation_id = $1", [solo])).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int as n from pending_blobs where key = $1", [key])).rows[0].n).toBe(1);
  });
});

it("what they forwarded to their own Agent goes, words and files; what it was copied from stays its writer's, and so does what others forwarded of theirs", async () => {
  const [p, friend, third] = [await person(), await person(), await person()];
  const x = (await mustCreateAgent(people, p)) as { id: string; conversationId: string };
  const { conversationId: chat } = await befriend(people, p, friend);
  const { conversationId: other } = await befriend(people, friend, third);
  const said = await put(chat, friend.id, "text", { text: "FORWARD_CANARY 周六见" });
  const key = `att-${randomUUID()}`;
  await blobs.put(key, Buffer.from("txt"));
  const { rows } = await db.query<{ id: string }>(
    "insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline, message_id) values ($1, $2, $3, 'FORWARD_CANARY.txt', 3, 'text/plain', false, $4) returning id",
    [chat, friend.id, key, said.id],
  );
  await db.query("update messages set kind = 'file', body = body || $2::jsonb where id = $1", [said.id, JSON.stringify({ attachment: { id: rows[0]!.id, name: "FORWARD_CANARY.txt", size: 3, inline: false } })]);
  const mine = await put(chat, p.id, "text", { text: "THEIRS_CANARY 好" });
  const forward = (who: Actor, to: string, seqs: number[], merged = false) => api(people, who, "POST", `/api/conversations/${to}/forwards`, { from: chat, seqs, clientTxn: randomUUID(), ...(merged ? { merged } : {}) });
  expect([(await forward(p, x.conversationId, [said.seq])).status, (await forward(p, x.conversationId, [said.seq, mine.seq], true)).status, (await forward(friend, other, [mine.seq, said.seq], true)).status]).toEqual([201, 201, 201]);
  expect(await holding(db, "FORWARD_CANARY", "select body as words from messages")).toBe(4);
  expect((await del(p)).status).toBe(200);
  await due(p.id);
  await eraseDue(deps());
  expect(await erased(p.id)).toBe(true);
  expect((await db.query("select distinct body from messages where conversation_id = $1", [x.conversationId])).rows).toEqual([{ body: { erased: true } }]);
  expect(await holding(db, "FORWARD_CANARY", "select body as words from messages")).toBe(2);
  // One stored file stood under all of them: it is there as long as any of the others is.
  expect((await db.query("select conversation_id as c from attachments where blob_key = $1", [key])).rows.map((r) => r.c).sort()).toEqual([chat, other].sort());
  const kept = (await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and kind = 'forward'", [other])).rows[0]!.seq;
  const { lines } = (await api(people, third, "GET", `/api/conversations/${other}/messages/${kept}/record`)).json;
  expect(lines.map((l: { name: string; text: string }) => [l.name === ERASED_NAME, l.text])).toEqual([[false, "FORWARD_CANARY 周六见"], [true, "THEIRS_CANARY 好"]]);
  const file = await people.inject({ method: "GET", url: `/api/attachments/${lines[0].files[0].id}`, headers: { cookie: third.cookie } } as never);
  expect([file.statusCode, file.body]).toEqual([200, "txt"]);
});

describe("after the 14 days the request is final", () => {
  it("a sign-in then does not cancel it: the account no longer exists (account_deleted), and the erasure goes on (BLOCK 6)", async () => {
    const p = await person();
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    const r = await signIn(people, p.email, p.password);
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ error: "account_deleted" });
    expect((await db.query("select deletion_requested_at is not null as asked from principals where id = $1", [p.id])).rows[0].asked).toBe(true);
    await eraseDue(deps());
    expect(await erased(p.id)).toBe(true);
  });

  it("the erasure re-checks under the person's lock: no request, or one not yet due, erases nothing", async () => {
    const p = await person();
    expect(await eraseAccount(deps(), p.id)).toEqual({ erased: false, files: 0 });
    expect((await del(p)).status).toBe(200);
    expect(await eraseAccount(deps(), p.id)).toEqual({ erased: false, files: 0 });
    expect(await erased(p.id)).toBe(false);
    expect((await db.query("select auth_user_id is not null as login from principals where id = $1", [p.id])).rows[0].login).toBe(true);
  });
});

describe("the list of erased accounts outside the database (BLOCK 7)", () => {
  it("an erasure writes the id to the file store's list before anything goes", async () => {
    const p = await person();
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    expect(await readErasureList(blobs)).toContain(p.id);
  });

  it("a backup from before the request brings the account back with no word of it in the database: the list, put back, erases it again", async () => {
    const q = await person();
    // (As the erasure wrote it, after the backup was taken.)
    await recordErasure(deps(), q.id);
    expect((await db.query("select count(*)::int as n from erasures where principal_id = $1", [q.id])).rows[0].n).toBe(0);
    await reapplyErasureList(deps());
    await eraseDue(deps());
    expect(await erased(q.id)).toBe(true);
  });

  it("the server puts the list back when it starts", async () => {
    const r = await person();
    await recordErasure(deps(), r.id);
    const second = await buildApp({ config: app.deps.config, db: app.deps.db, blobs }, { answerFloor: NO_ANSWER_FLOOR });
    try {
      await second.ready();
      expect((await db.query("select count(*)::int as n from erasures where principal_id = $1", [r.id])).rows[0].n).toBe(1);
    } finally {
      await second.close();
    }
  });
});

describe("the last letter: a person is told once that their account is gone", () => {
  const letters = async (email: string) => (await db.query<{ subject: string; body: string; html: string | null }>("select subject, body, html from mail_outbox where recipient = $1 and kind = 'account_erased'", [email])).rows;
  /** What a backup from before the erasure brings back: the row and its login, as they were. */
  async function restored(id: string, email: string) {
    const login = randomUUID();
    await db.query(`insert into "user" (id, email, name, "emailVerified", "createdAt", "updatedAt") values ($1, $2, 'x', true, now(), now())`, [login, email]);
    await db.query("update principals set auth_user_id = $2, erased_at = null where id = $1", [id, login]);
    await db.query("delete from erasures where principal_id = $1", [id]);
    await db.query("delete from mail_outbox where recipient = $1", [email]);
  }

  it("written in the erasure's own transaction, after every other mail of theirs went: what is gone, what stays, nothing to do; no name in it", async () => {
    const p = await person();
    expect((await del(p)).status).toBe(200);
    expect(await letters(p.email)).toEqual([]);
    await due(p.id);
    await eraseDue(deps());
    const [mail, more] = await letters(p.email);
    expect(more).toBeUndefined();
    expect(mail!.subject).toBe("你的 Haiyo 账号已删除");
    for (const copy of [mail!.body, mail!.html!]) {
      for (const words of ["已经彻底删除", "已注销用户", "不需要再做什么"]) expect([words, copy.includes(words)]).toEqual([words, true]);
      expect(copy.includes(p.handle)).toBe(false);
    }
    expect((await db.query("select kind from mail_outbox where recipient = $1", [p.email])).rows).toEqual([{ kind: "account_erased" }]);
  });

  it("an erasure that fails writes none, and the one that then succeeds writes it, also when the server was started again in between", async () => {
    const p = await person();
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    const broken = { ...deps(), db: { ...db, query: db.query.bind(db), tx: async <T>(fn: Parameters<typeof db.tx>[0]) => {
      return db.tx(async (t) => {
        const out = await fn(t);
        if ((await t.query("select 1 from principals where id = $1 and erased_at is not null", [p.id])).rowCount) throw new Error("simulated failure");
        return out;
      }) as Promise<T>;
    } } } as unknown as Parameters<typeof eraseDue>[0];
    await eraseDue(broken);
    expect([await erased(p.id), (await letters(p.email)).length]).toEqual([false, 0]);
    await reapplyErasureList(deps());
    await eraseDue(deps());
    expect([await erased(p.id), (await letters(p.email)).length]).toEqual([true, 1]);
  });

  it("erased again after a restored backup: no second letter", async () => {
    const p = await person();
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    expect(await letters(p.email)).toHaveLength(1);
    await restored(p.id, p.email);
    expect(await reapplyErasureList(deps())).toBe(1);
    await eraseDue(deps());
    expect([await erased(p.id), (await letters(p.email)).length]).toEqual([true, 0]);
  });
});

describe("the re-review of 2026-12-16 (round 3)", () => {
  it("the list is put back before the server serves anything, and asked again until the file store answers", async () => {
    const r = await person();
    await recordErasure(deps(), r.id);
    let refused = 0;
    const flaky: BlobStore = {
      ...blobs,
      get: async (key, range) => {
        if (key === ERASURE_LIST_KEY && refused < 2) {
          refused++;
          throw Object.assign(new Error("simulated blob store outage"), { code: "EIO" });
        }
        return blobs.get(key, range);
      },
    };
    const second = await buildApp({ config: app.deps.config, db: app.deps.db, blobs: flaky }, { answerFloor: NO_ANSWER_FLOOR, erasureListRetryMs: 5 });
    try {
      await second.ready();
      expect(refused).toBe(2);
      expect((await db.query("select count(*)::int as n from erasures where principal_id = $1", [r.id])).rows[0].n).toBe(1);
    } finally {
      await second.close();
    }
  });

  it("the list carries the hashes of their handles: a backup from before they even signed up cannot free their name", async () => {
    const p = await person();
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    const hash = handleHash(p.handle);
    // (A backup from before: the database has no word of the name.)
    await db.query("delete from erased_handles where hash = $1", [hash]);
    await reapplyErasureList(deps());
    expect((await db.query("select count(*)::int as n from erased_handles where hash = $1", [hash])).rows[0].n).toBe(1);
  });

  it("a group of only their Agents loses its title, and their Agents' names (handles) go like their own", async () => {
    const p = await person();
    const x = (await mustCreateAgent(people, p, { handle: "xsecretname" })) as { id: string };
    const y = (await mustCreateAgent(people, p, { handle: "ysecretname" })) as { id: string };
    const made = await api(people, p, "POST", "/api/conversations", { title: "TITLE_CANARY 我的私密群", memberIds: [], agentIds: [x.id, y.id] });
    expect(made.status).toBe(201);
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    expect((await db.query("select title from conversations where id = $1", [made.json.id])).rows[0].title).toBeNull();
    const handles = (await db.query<{ h: string }>("select handle::text as h from principals where id = any($1::uuid[])", [[x.id, y.id]])).rows.map((r) => r.h);
    expect(handles.some((h) => h.includes("secretname"))).toBe(false);
  });

  it("another owner's memory: the speaker's name becomes 已注销用户 in a change's operations and in a notice's linked line; an older notice without a per-line link stays as it is", async () => {
    const p = await person();
    const o = await person();
    const z = (await mustCreateAgent(people, o)) as { id: string; conversationId: string };
    const name = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [p.id])).rows[0]!.n;
    const saidAt = new Date().toISOString();
    const change = (await db.query<{ id: string }>(
      `insert into memory_changes (owner_id, agent_id, conversation_id, status, ops) values ($1, $2, $3, 'applied', $4::jsonb) returning id::text`,
      [o.id, z.id, z.conversationId, JSON.stringify([{ op: "hearsay_add", hearsayId: randomUUID(), conversationId: z.conversationId, speakerId: p.id, speakerName: name, text: "说了一句", saidAt, createdAt: null }])],
    )).rows[0]!.id;
    await put(z.conversationId, z.id, "system", {
      event: "memory_changed", actorId: z.id, changeId: change, lines: [`听说：「${name}」在「群」里说：说了一句`], vaultLines: [false],
      heard: [{ conversationId: z.conversationId, speakerId: p.id, saidAt }], pending: false, unlock: false, full: false, status: "applied", text: "记忆已更新",
    });
    await put(z.conversationId, z.id, "system", {
      event: "memory_changed", actorId: z.id, changeId: randomUUID(), lines: [`听说：「${name}」在「群」里说：更早的一句`], vaultLines: [false],
      pending: false, unlock: false, full: false, status: "applied", text: "记忆已更新",
    });
    expect((await del(p)).status).toBe(200);
    await due(p.id);
    await eraseDue(deps());
    const ops = (await db.query<{ ops: Array<{ speakerName: string }> }>("select ops from memory_changes where id = $1", [change])).rows[0]!.ops;
    expect(ops.map((op) => op.speakerName)).toEqual([ERASED_NAME]);
    const notices = (await db.query<{ body: { lines: string[] } }>("select body from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'memory_changed' order by seq", [z.conversationId])).rows;
    expect(notices.map((n) => n.body.lines[0])).toEqual([`听说：「${ERASED_NAME}」在「群」里说：说了一句`, `听说：「${name}」在「群」里说：更早的一句`]);
  });
});
