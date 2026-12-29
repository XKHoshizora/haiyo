import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { eraseDue } from "../src/accounts/erase.ts";
import { DELETION_GRACE_DAYS } from "../src/accounts/withdraw.ts";
import { discardBlob, holdBlob, sweepPendingBlobs } from "../src/attachments/pending.ts";
import { shareAttachments, sweepOrphans, usedBytes, type AttachmentQuotas } from "../src/attachments/store.ts";
import { lockForWrite } from "../src/conversations/store.ts";
import type { Tx } from "../src/db.ts";
import { recallMessage } from "../src/messages/recall.ts";
import { removeAttachments } from "../src/messages/removed.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { holdLocks, waitersBehind } from "./helpers/locks.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner } from "./helpers/operators.ts";

/**
 * A file passed on to another chat (docs/design/2026-12-29-forwarding.md, "Files are shared, not copied"): several attachments name one
 * stored file. It is there for as long as one of them is, whoever takes the others away and however, and it is gone with the last.
 */
const { blobs, files, probe } = useProbeBlobs("af-shared-");
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ...ADMIN_ENV, ATTACHMENTS_PER_MESSAGE: "10" }, { social: { enabled: true }, legal: { required: false } }),
  blobs,
  agentWorker: false,
});
/** The app as people reach it: on the user host (the admin host answers only the back office). */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});
beforeEach(() => clearOperators(db));

let n = 0;
/** a and b are friends, and so are b and c: `from` is the first chat, `to` the second. */
async function chats() {
  const tag = `${++n}${Math.random().toString(36).slice(2, 6)}`;
  const [a, b, c] = [await signUp(people, `sa${tag}`), await signUp(people, `sb${tag}`), await signUp(people, `sc${tag}`)];
  return { a, b, c, from: (await befriend(people, a, b)).conversationId, to: (await befriend(people, b, c)).conversationId };
}
async function upload(who: Actor, conv: string, data: Buffer | string = randomUUID(), filename = "note.txt"): Promise<string> {
  const res = await people.inject({
    method: "POST", url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  } as never);
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
async function send(who: Actor, conv: string, ids: string[]): Promise<number> {
  const res = await api(people, who, "POST", `/api/conversations/${conv}/${ids.length === 1 ? "messages" : "albums"}`, {
    clientTxn: randomUUID(), ...(ids.length === 1 ? { attachmentId: ids[0] } : { attachmentIds: ids }),
  });
  expect(res.status).toBe(201);
  return res.json.message.seq;
}
const inTarget = async (t: Tx, who: Actor, ids: string[], to: string, quotas: AttachmentQuotas = app.deps.config) => {
  await lockForWrite(t, to, who.id);
  return shareAttachments(t, who.id, ids, to, quotas);
};
const share = (who: Actor, ids: string[], to: string, quotas?: AttachmentQuotas) => db.tx((t) => inTarget(t, who, ids, to, quotas));
/** Passed on and sent: the new attachment's id and the message's seq. */
async function passOn(who: Actor, id: string, to: string): Promise<{ id: string; seq: number }> {
  const made = (await share(who, [id], to))![0]!;
  return { id: made.id, seq: await send(who, to, [made.id]) };
}
const recall = async (who: Actor, conv: string, seq: number) => (await api(people, who, "POST", `/api/conversations/${conv}/messages/${seq}/recall`, {})).status;
const download = async (who: Actor, id: string) => {
  const res = await people.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: who.cookie } } as never);
  return res.statusCode === 200 ? res.body : res.statusCode;
};
const rowOf = async (id: string) => (await db.query("select * from attachments where id = $1", [id])).rows[0];
const keyOf = async (id: string) => (await rowOf(id)).blob_key as string;
const held = async () => (await db.query<{ key: string }>("select key from pending_blobs order by key")).rows.map((r) => r.key);
/** Every held blob looked at now, however young: how many went, and what was logged. */
async function sweep() {
  const errors: unknown[] = [];
  const swept = await sweepPendingBlobs({ db, blobs }, -60_000, { error: (d) => void errors.push(d) });
  return { swept, errors };
}
const noLog = { error: (details: unknown) => expect.fail(JSON.stringify(details)) };

describe("sharing", () => {
  it("makes a row of the forwarder's in the other chat over the same stored file, which the send takes as any upload of theirs", async () => {
    const { b, c, a, from, to } = await chats();
    const id = await upload(a, from, "第一行\n第二行");
    await send(a, from, [id]);
    // (What a drawn picture and an Agent's document have besides stays with the chat they came from. A preview goes along.)
    const preview = { title: "第一行", lines: ["第二行"] };
    await db.query(
      "update attachments set preview = $2::jsonb, made = $3::jsonb, original_key = 'att-shared-original', original_size = 9, original_mime = 'image/png' where id = $1",
      [id, JSON.stringify(preview), JSON.stringify({ title: "第一行" })],
    );
    const [made] = (await share(b, [id], to))!;
    expect(made).toEqual({ id: expect.any(String), name: "note.txt", size: 19, inline: false, mime: expect.any(String) });
    expect(made!.id).not.toBe(id);
    const source = await rowOf(id);
    const row = await rowOf(made!.id);
    expect(source.preview).toEqual(preview);
    expect(row).toEqual({
      ...source, id: made!.id, conversation_id: to, uploader_id: b.id, message_id: null, created_at: expect.any(Date),
      original_key: null, original_size: null, original_mime: null, made: null,
    });
    expect([files().length, probe.puts.length, await held()]).toEqual([1, 1, []]);
    // Nobody else's to read until it is sent, and then the other chat's.
    expect(await download(c, made!.id)).toBe(404);
    await send(b, to, [made!.id]);
    expect(await download(c, made!.id)).toBe("第一行\n第二行");
    expect(await download(c, id)).toBe(404);
  });

  it("keeps the order it was asked in, gives a file named twice two rows, and makes nothing at all when one is not theirs to read now", async () => {
    const { a, b, c, from, to } = await chats();
    const ids = [await upload(a, from, "x"), await upload(a, from, "yy"), await upload(a, from, "zzz")];
    await send(a, from, ids);
    const made = (await share(b, [ids[2]!, ids[0]!, ids[2]!], to))!;
    expect(made.map((m) => m.size)).toEqual([3, 1, 3]);
    expect(new Set(made.map((m) => m.id)).size).toBe(3);
    expect(await share(b, [], to)).toEqual([]);

    const count = async () => (await db.query("select 1 from attachments")).rowCount;
    const before = await count();
    const unsent = await upload(b, from);
    // Never a reader of that chat; one of them unknown; their own that no message carries.
    expect(await share(c, [ids[0]!], to)).toBeNull();
    expect(await share(b, [ids[0]!, randomUUID()], to)).toBeNull();
    expect(await share(b, [ids[0]!, unsent], to)).toBeNull();
    expect(await count()).toBe(before! + 1);
  });

  it("somebody who left the chat it came from, or was not there yet, has nothing of it to pass on", async () => {
    const { a, b, c, to } = await chats();
    const d = await signUp(people, `sd${n}${Math.random().toString(36).slice(2, 6)}`);
    await befriend(people, a, c);
    await befriend(people, a, d);
    const g = await group(people, a, "team", [b, d]);
    const early = await upload(a, g);
    await send(a, g, [early]);
    expect((await api(people, a, "POST", `/api/conversations/${g}/members`, { principalId: c.id })).status).toBe(201);
    expect(await share(c, [early], to)).toBeNull();
    expect(await share(b, [early], to)).toHaveLength(1);
    expect((await api(people, b, "POST", `/api/conversations/${g}/leave`, { keepAgents: false })).status).toBe(200);
    expect(await share(b, [early], to)).toBeNull();
  });
});

describe("a file goes with the last message that has it", () => {
  it("recalled where it came from, it is still there where it went; recalled there too, it is gone", async () => {
    const { a, b, c, from, to } = await chats();
    const id = await upload(a, from, "kept");
    const seq = await send(a, from, [id]);
    const passed = await passOn(b, id, to);
    const again = await passOn(c, passed.id, to);

    expect(await recall(a, from, seq)).toBe(200);
    expect(await download(b, id)).toBe(404);
    expect(await download(c, passed.id)).toBe("kept");
    expect(await recall(b, to, passed.seq)).toBe(200);
    expect(await download(b, again.id)).toBe("kept");
    // (Kept, and no longer held: nothing is left for the sweep to look at.)
    expect([files().length, await held()]).toEqual([1, []]);
    expect(await recall(c, to, again.seq)).toBe(200);
    expect([files(), await held()]).toEqual([[], []]);
  });

  it("at the same moment: a recall waits for whoever is passing the file on, and leaves it to them", async () => {
    const { a, b, c, from, to } = await chats();
    const id = await upload(a, from, "kept");
    const seq = await send(a, from, [id]);
    let made: string | undefined;
    const passing = holdLocks(db, async (t) => void (made = (await inTarget(t, b, [id], to))![0]!.id));
    const pid = await passing.pid;
    const recalled = recall(a, from, seq);
    const waited = await waitersBehind(db, pid);
    passing.release();
    await passing.done;
    expect(waited).toBe(true);
    expect(await recalled).toBe(200);
    expect([await rowOf(id), files().length, await held()]).toEqual([undefined, 1, []]);
    await send(b, to, [made!]);
    expect(await download(c, made!)).toBe("kept");
  });

  it("at the same moment: passed on behind a recall, there is nothing to pass on, and the file goes", async () => {
    const { a, b, from, to } = await chats();
    const id = await upload(a, from);
    const key = await keyOf(id);
    const seq = await send(a, from, [id]);
    let keys: string[] = [];
    const recalling = holdLocks(db, async (t) => void (keys = (await recallMessage(t, a.id, from, seq))!.keys));
    const pid = await recalling.pid;
    const passed = share(b, [id], to);
    const waited = await waitersBehind(db, pid);
    recalling.release();
    await recalling.done;
    expect(waited).toBe(true);
    expect(await passed).toBeNull();
    expect(keys).toEqual([key]);
    for (const k of keys) await discardBlob({ db, blobs }, k, noLog);
    expect([(await db.query("select 1 from attachments")).rowCount, files(), await held()]).toEqual([0, [], []]);
  });

  it("two removals at the same moment, each of one of the last two: the first to delete waits for the other, sees that nobody has the file now, and it goes", async () => {
    const { a, b, from, to } = await chats();
    const id = await upload(a, from);
    const key = await keyOf(id);
    await send(a, from, [id]);
    const passed = await passOn(b, id, to);
    const [first, second] = [(await rowOf(id)).message_id, (await rowOf(passed.id)).message_id];
    await db.tx((t) => removeAttachments(t, first));
    const removing = holdLocks(db, (t) => removeAttachments(t, second));
    const pid = await removing.pid;
    const discarded = discardBlob({ db, blobs }, key, noLog);
    const waited = [await waitersBehind(db, pid), files()];
    removing.release();
    await removing.done;
    expect(waited).toEqual([true, [key]]);
    await discarded;
    expect([files(), await held()]).toEqual([[], []]);
    // (The other's own turn: there is nothing left to do, and nothing to say.)
    await discardBlob({ db, blobs }, key, noLog);
  });

  it("at the same moment: an album is recalled in the order a forward takes its files, so neither waits for the other for ever", async () => {
    const { a, b, from, to } = await chats();
    const uploads = [await upload(a, from, "first"), await upload(a, from, "second")];
    // The one a forward takes last stands first in the table.
    const [high, low] = [`f${randomUUID().slice(1)}`, `0${randomUUID().slice(1)}`];
    await db.query("update attachments set id = $2 where id = $1", [uploads[0], high]);
    await db.query("update attachments set id = $2 where id = $1", [uploads[1], low]);
    const seq = await send(a, from, [high, low]);
    let made: string[] = [];
    const passing = holdLocks(
      db,
      (t) => t.query("select 1 from attachments where id = $1 for share", [low]),
      async (t) => void (made = (await inTarget(t, b, [high, low], to))!.map((m) => m.name)),
    );
    const pid = await passing.pid;
    const recalled = recall(a, from, seq);
    const waited = await waitersBehind(db, pid);
    passing.release();
    await passing.done;
    expect([waited, await recalled, made.length, files().length]).toEqual([true, 200, 2, 2]);
  });

  it("an operator removes one of the two messages: the other keeps its file, until it is removed as well", async () => {
    const owner = await enrolledOwner(app, db);
    const { a, b, c, from, to } = await chats();
    const id = await upload(a, from, "kept");
    const seq = await send(a, from, [id]);
    const passed = await passOn(b, id, to);
    const hide = async (who: Actor, conversationId: string, messageSeq: number) => {
      const report = await api(people, who, "POST", "/api/reports/content", { reason: "harassment", kind: "message", conversationId, seq: messageSeq, attach: false });
      expect(report.status).toBe(201);
      const done = await owner.b.call("POST", "/api/admin/commands/message.hide", { operationId: randomUUID(), input: { reportId: report.json.id }, reasonCategory: "other", caseRef: "R-1229-1" });
      expect(done.status).toBe(200);
    };
    await hide(c, to, passed.seq);
    expect(await download(c, passed.id)).toBe(404);
    expect(await download(b, id)).toBe("kept");
    await hide(b, from, seq);
    expect([files(), await held()]).toEqual([[], []]);
  });

  it("the account of whoever uploaded it is erased: what they passed on to others stays theirs to open, and the rest goes", async () => {
    const { a, b } = await chats();
    const c = await signUp(people, `se${n}${Math.random().toString(36).slice(2, 6)}`);
    await befriend(people, a, c);
    const g = await group(people, a, "team", [b, c]);
    const own = (await mustCreateAgent(people, a)).conversationId as string;
    const [kept, alone] = [await upload(a, own, "kept"), await upload(a, own, "alone")];
    const [key, gone] = [await keyOf(kept), await keyOf(alone)];
    await send(a, own, [kept]);
    await send(a, own, [alone]);
    const passed = await passOn(a, kept, g);
    expect((await api(people, a, "POST", "/api/me/delete", { password: a.password })).status).toBe(200);
    await db.query("update principals set deletion_requested_at = now() - make_interval(days => $2 + 1) where id = $1", [a.id, DELETION_GRACE_DAYS]);
    await eraseDue({ db, blobs, conversations: app.deps.conversations, log: app.log, config: app.deps.config });
    expect([await rowOf(kept), await rowOf(alone), (await held()).sort()]).toEqual([undefined, undefined, [key, gone].sort()]);
    // The one that is still named is kept, which is nothing to report.
    expect(await sweep()).toEqual({ swept: 1, errors: [] });
    expect(await held()).toEqual([]);
    expect(files()).toContain(key);
    expect(files()).not.toContain(gone);
    expect(await download(b, passed.id)).toBe("kept");
  });

  it("a file passed on and never sent is swept as any upload is, and leaves the sent one its bytes; the other way round as well", async () => {
    const { a, b, c, from, to } = await chats();
    const id = await upload(a, from, "kept");
    const seq = await send(a, from, [id]);
    const [unsent] = (await share(b, [id], to))!;
    const old = (which: string) => db.query("update attachments set created_at = now() - interval '2 hours' where id = $1", [which]);
    await old(unsent!.id);
    expect(await sweepOrphans({ db, blobs }, 60, noLog)).toBe(1);
    expect([await rowOf(unsent!.id), await download(b, id), await held()]).toEqual([undefined, "kept", []]);

    const [last] = (await share(b, [id], to))!;
    expect(await recall(a, from, seq)).toBe(200);
    expect(files().length).toBe(1);
    await send(b, to, [last!.id]);
    expect(await download(c, last!.id)).toBe("kept");
  });

  it("a removal that lost its connection before the file was looked at leaves that to the sweep, which asks the same", async () => {
    const { a, b, c, from, to } = await chats();
    const id = await upload(a, from, "kept");
    await send(a, from, [id]);
    const passed = await passOn(b, id, to);
    const [first, second] = [(await rowOf(id)).message_id, (await rowOf(passed.id)).message_id];
    await db.tx((t) => removeAttachments(t, first));
    expect(await sweep()).toEqual({ swept: 0, errors: [] });
    expect([await download(c, passed.id), await held()]).toEqual(["kept", []]);
    await db.tx((t) => removeAttachments(t, second));
    expect(await sweep()).toEqual({ swept: 1, errors: [] });
    expect([files(), await held()]).toEqual([[], []]);
  });

  it("a store that fails keeps the file held, and the sweep deletes it later", async () => {
    const { a, from } = await chats();
    const id = await upload(a, from);
    const key = await keyOf(id);
    await db.tx(async (t) => {
      await t.query("delete from attachments where id = $1", [id]);
      await holdBlob(t, key);
    });
    probe.failNextDeletes = 1;
    const errors: unknown[] = [];
    await discardBlob({ db, blobs }, key, { error: (d) => void errors.push(d) });
    expect([errors, files(), await held()]).toEqual([[{ key, outcome: "blob_delete_failed" }], [key], [key]]);
    expect(await sweep()).toEqual({ swept: 1, errors: [] });
    expect([files(), await held()]).toEqual([[], []]);
  });
});

describe("what a shared file takes of the allowances", () => {
  it("one file counts once for each person who has it and once for the site, in however many chats; a drawn picture's original as before", async () => {
    const { a, b, c, from, to } = await chats();
    const id = await upload(a, from, "x".repeat(1000));
    const seq = await send(a, from, [id]);
    const used = async () => ({ site: (await usedBytes(db)).site, a: (await usedBytes(db, a.id)).uploader, b: (await usedBytes(db, b.id)).uploader, c: (await usedBytes(db, c.id)).uploader });
    expect(await used()).toEqual({ site: 1000, a: 1000, b: 0, c: 0 });
    const passed = await passOn(b, id, to);
    await passOn(b, id, to);
    await passOn(b, id, from);
    expect(await used()).toEqual({ site: 1000, a: 1000, b: 1000, c: 0 });
    await db.query("update attachments set original_key = 'att-shared-original', original_size = 70, original_mime = 'image/png' where id = $1", [id]);
    expect(await used()).toEqual({ site: 1070, a: 1000, b: 1000, c: 0 });
    // The first uploader's own is gone: theirs is free again, and the site still has the file.
    expect(await recall(a, from, seq)).toBe(200);
    expect(await used()).toEqual({ site: 1000, a: 0, b: 1000, c: 0 });
    expect(await download(c, passed.id)).toBe("x".repeat(1000));
  });

  it("only what is new to a person is asked of their allowance, and the site's is asked nothing; what does not fit is refused as an upload is, and nothing is made", async () => {
    const { a, b, from, to } = await chats();
    const ids = [await upload(a, from, "x".repeat(1000)), await upload(a, from, "y".repeat(500))];
    await send(a, from, ids);
    const quotas = (attachmentQuotaBytes: number, attachmentSiteQuotaBytes = 1_000_000): AttachmentQuotas => ({ attachmentQuotaBytes, attachmentSiteQuotaBytes });
    const mine = async () => (await db.query("select 1 from attachments where uploader_id = $1", [b.id])).rowCount;
    await expect(share(b, ids, to, quotas(1499))).rejects.toMatchObject({ code: "too_large", details: { reason: "quota" } });
    expect(await mine()).toBe(0);
    // (Twice in one message is still one file; and the site, full as it is, stores nothing more.)
    expect(await share(b, [ids[0]!, ids[1]!, ids[0]!], to, quotas(1500, 1))).toHaveLength(3);
    // What they have already is passed on again however little is left.
    expect(await share(b, ids, to, quotas(1, 1))).toHaveLength(2);
    const other = await upload(a, from, "z");
    await send(a, from, [other]);
    await expect(share(b, [ids[0]!, other], to, quotas(1500))).rejects.toMatchObject({ code: "too_large" });
    expect(await mine()).toBe(5);
  });
});
