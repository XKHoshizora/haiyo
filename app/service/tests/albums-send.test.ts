import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sweepOrphans } from "../src/attachments/store.ts";
import { albumText } from "../src/messages/model.ts";
import { isKeyed } from "../src/words/lock.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { holdThen, someoneWaits } from "./helpers/locks.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * Several attachments in one message, step 1 (design 2026-12-01 §4.2-4.3, §10 "Step 1"): the album route
 * `POST /api/conversations/:id/albums`, the claim of all its files or none with the refusal's states, and the fingerprint that
 * makes a repeated `clientTxn` return the stored message only for the same request — on both send routes.
 */
const { blobs, files: blobFiles } = useProbeBlobs("af-albums-");

const RANDOM_ID = "00000000-0000-4000-8000-000000000000";
let txn = 0;
const key = () => `al${++txn}`;

function helpers(app: ReturnType<typeof useApp>["app"], db: ReturnType<typeof useApp>["db"]) {
  const upload = async (who: Actor, conv: string, name = "a.txt", data = `file ${name} ${++txn}`): Promise<string> => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv}/attachments`,
      headers: { cookie: who.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: name, type: "application/octet-stream", data }]),
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  };
  const uploads = async (who: Actor, conv: string, n: number): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 1; i <= n; i++) ids.push(await upload(who, conv, `f${i}.txt`));
    return ids;
  };
  const album = (who: Actor, conv: string, body: object) => api(app, who, "POST", `/api/conversations/${conv}/albums`, body);
  const send = (who: Actor, conv: string, body: object) => api(app, who, "POST", `/api/conversations/${conv}/messages`, body);
  const count = async (sql: string, params: unknown[] = []) => Number((await db.query<{ n: string }>(sql, params)).rows[0]!.n);
  const messages = (conv: string) => count("select count(*) n from messages where conversation_id = $1", [conv]);
  /** Attachment id → the message id it is linked to (null: unsent), for the ids given. */
  const links = async (ids: string[]) =>
    Object.fromEntries(
      (await db.query<{ id: string; message_id: string | null }>("select id, message_id from attachments where id = any($1::uuid[])", [ids])).rows.map((r) => [
        r.id,
        r.message_id,
      ]),
    );
  const backdate = (id: string, minutes: number) =>
    db.query("update attachments set created_at = now() - make_interval(mins => $2) where id = $1", [id, minutes]);
  return { upload, uploads, album, send, count, messages, links, backdate };
}

/** The fingerprint as design §4.3 defines it: sha-256 (hex) of `[text ?? "", ids, replyToSeq ?? null, [[id, start, length]…]]`. */
const fingerprint = (text: string, ids: string[], replyToSeq: number | null, mentions: Array<[string, number, number]>) =>
  createHash("sha256").update(JSON.stringify([text, ids, replyToSeq, mentions])).digest("hex");

describe("the album route, as shipped (ATTACHMENTS_PER_MESSAGE unset: 10)", () => {
  const { app, db } = useApp({ blobs });
  const h = helpers(app, db);

  it("2 and 10 files: one file message, the files in the picker's order, every one linked to it, caption and hint, readable and downloadable by a member", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const [u1, u2, u3] = await h.uploads(a, dm, 3);
    const picked = [u3!, u1!, u2!];

    const sent = await h.album(a, dm, { clientTxn: key(), text: "这些都是什么文件？", attachmentIds: picked });
    expect(sent.status, JSON.stringify(sent.json)).toBe(201);
    expect(sent.json.duplicate).toBe(false);
    const m = sent.json.message;
    expect(m).toMatchObject({ kind: "file", caption: "这些都是什么文件？", text: albumText("这些都是什么文件？", 3) });
    expect(m.attachments.map((f: { id: string }) => f.id)).toEqual(picked);
    expect(m.attachments.map((f: { name: string }) => f.name)).toEqual(["f3.txt", "f1.txt", "f2.txt"]);
    expect(m.attachment).toEqual(m.attachments[0]);
    const stored = (await db.query("select id, body from messages where conversation_id = $1 and seq = $2", [dm, m.seq])).rows[0];
    expect(stored.body.attachment).toBeUndefined();
    expect(stored.body.attachments.map((f: { id: string }) => f.id)).toEqual(picked);
    expect(await h.links(picked)).toEqual(Object.fromEntries(picked.map((id) => [id, stored.id])));

    const seen = await api(app, b, "GET", `/api/conversations/${dm}/messages/${m.seq}`);
    expect(seen.json.message.attachments.map((f: { id: string }) => f.id)).toEqual(picked);
    for (const id of picked) expect((await app.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: b.cookie } })).statusCode).toBe(200);

    const ten = await h.uploads(a, dm, 10);
    const captionless = await h.album(a, dm, { clientTxn: key(), attachmentIds: ten });
    expect(captionless.status).toBe(201);
    expect(captionless.json.message).toMatchObject({ kind: "file", caption: "", text: albumText("", 10) });
    expect(captionless.json.message.attachments.map((f: { id: string }) => f.id)).toEqual(ten);
  });

  it("1 or 11 ids, a repeated id (also differing only in case), an unknown key, a malformed id: 400 invalid_request, nothing stored, nothing linked", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const ids = await h.uploads(a, dm, 11);
    const before = await h.messages(dm);
    const bad = [
      { clientTxn: key(), attachmentIds: ids.slice(0, 1) },
      { clientTxn: key(), attachmentIds: ids },
      { clientTxn: key(), attachmentIds: [] },
      { clientTxn: key(), attachmentIds: [ids[0], ids[1], ids[0]] },
      { clientTxn: key(), attachmentIds: [ids[0], ids[0]!.toUpperCase()] },
      { clientTxn: key(), attachmentIds: ids.slice(0, 2), attachmentId: ids[2] },
      { clientTxn: key(), attachmentIds: ids.slice(0, 2), extra: true },
      { clientTxn: key(), attachmentIds: [ids[0], "not-a-uuid"] },
      { attachmentIds: ids.slice(0, 2) },
      { clientTxn: "has space", attachmentIds: ids.slice(0, 2) },
    ];
    for (const body of bad) expect(await h.album(a, dm, body), JSON.stringify(body)).toEqual({ status: 400, json: { error: "invalid_request" } });
    expect(await h.messages(dm)).toBe(before);
    expect(Object.values(await h.links(ids))).toEqual(ids.map(() => null));
  });

  it("a repeat is refused before any lock: 400 at once while another transaction holds the conversation's row", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const g = await group(app, a, "g", [b, await signUp(app, "carol")]);
    const [x] = await h.uploads(a, g, 1);
    const holder = holdThen(db, ["select 1 from conversations where id = $1 for update", [g]], ["select 1", []]);
    await holder.locked;
    try {
      expect(await h.album(a, g, { clientTxn: key(), attachmentIds: [x, x!.toUpperCase()] })).toEqual({ status: 400, json: { error: "invalid_request" } });
    } finally {
      holder.release();
      await holder.done;
    }
  });

  it("[a,b] ∥ [b,a]: no deadlock — one album is stored, the other stores nothing and names both files `sent`", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const g = await group(app, a, "g", [b, await signUp(app, "carol")]);
    const [x, y] = (await h.uploads(a, g, 2)) as [string, string];
    const before = await h.messages(g);
    const [one, two] = await Promise.all([h.album(a, g, { clientTxn: key(), attachmentIds: [x, y] }), h.album(a, g, { clientTxn: key(), attachmentIds: [y, x] })]);
    const statuses = [one.status, two.status].sort();
    expect(statuses).toEqual([201, 400]);
    const [won, lost] = one.status === 201 ? [one, two] : [two, one];
    const lostIds = lost === one ? [x, y] : [y, x];
    expect(lost.json).toEqual({ error: "attachment_unavailable", ids: lostIds.map((id) => ({ id, state: "sent" })) });
    expect(await h.messages(g)).toBe(before + 1);
    const winner = (await db.query("select id from messages where conversation_id = $1 and seq = $2", [g, won.json.message.seq])).rows[0].id;
    expect(await h.links([x, y])).toEqual({ [x]: winner, [y]: winner });
  });

  it("[a,b] ∥ [b,c]: the loser stores nothing, `b` is `sent`, its own other file stays unsent", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const g = await group(app, a, "g", [b, await signUp(app, "carol")]);
    const [x, y, z] = (await h.uploads(a, g, 3)) as [string, string, string];
    const before = await h.messages(g);
    const [one, two] = await Promise.all([h.album(a, g, { clientTxn: key(), attachmentIds: [x, y] }), h.album(a, g, { clientTxn: key(), attachmentIds: [y, z] })]);
    expect([one.status, two.status].sort()).toEqual([201, 400]);
    const lost = one.status === 400 ? one : two;
    expect(lost.json).toEqual({ error: "attachment_unavailable", ids: [{ id: y, state: "sent" }] });
    expect(await h.messages(g)).toBe(before + 1);
    const linked = await h.links([x, y, z]);
    const spare = one.status === 400 ? x : z;
    expect(linked[spare]).toBeNull();
    expect(Object.values(linked).filter((v) => v !== null)).toHaveLength(2);
  });

  it("the refusal's states, in the request's order: `sent` (mine here, in a message), `expired` (swept), `not_yours` (someone else's, unknown, mine elsewhere); all ids linked or none", async () => {
    const [a, b, c] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol")];
    const g = await group(app, a, "g", [b, c]);
    const elsewhereConv = await group(app, a, "other", [c, b]);
    const [mineSent, swept, fresh] = (await h.uploads(a, g, 3)) as [string, string, string];
    expect((await h.send(a, g, { clientTxn: key(), attachmentId: mineSent })).status).toBe(201);
    await h.backdate(swept, 61);
    expect(await sweepOrphans({ db, blobs }, 60)).toBe(1);
    const others = await h.upload(b, g, "bob.txt");
    const elsewhere = await h.upload(a, elsewhereConv, "elsewhere.txt");
    const before = await h.messages(g);

    const asked = [mineSent, swept, others, fresh, RANDOM_ID, elsewhere];
    const refused = await h.album(a, g, { clientTxn: key(), text: "看看", attachmentIds: asked });
    expect(refused).toEqual({
      status: 400,
      json: {
        error: "attachment_unavailable",
        ids: [
          { id: mineSent, state: "sent" },
          { id: swept, state: "expired" },
          { id: others, state: "not_yours" },
          { id: RANDOM_ID, state: "not_yours" },
          { id: elsewhere, state: "not_yours" },
        ],
      },
    });
    expect(await h.messages(g)).toBe(before);
    expect(await h.links([fresh, others, elsewhere])).toEqual({ [fresh]: null, [others]: null, [elsewhere]: null });

    // Someone else's SENT file reads as theirs, never as "sent": nothing about others' rows is told.
    expect((await h.send(b, g, { clientTxn: key(), attachmentId: others })).status).toBe(201);
    expect((await h.album(a, g, { clientTxn: key(), attachmentIds: [fresh, others] })).json).toEqual({ error: "attachment_unavailable", ids: [{ id: others, state: "not_yours" }] });
    // Nor is another person's swept upload "expired" for me.
    const bobsOld = await h.upload(b, g, "old.txt");
    await h.backdate(bobsOld, 61);
    expect(await sweepOrphans({ db, blobs }, 60)).toBe(1);
    expect((await h.album(a, g, { clientTxn: key(), attachmentIds: [fresh, bobsOld] })).json).toEqual({ error: "attachment_unavailable", ids: [{ id: bobsOld, state: "not_yours" }] });
  });

  it("who may send: a stranger 404, a quote they cannot see 400; picked mentions are checked and stored", async () => {
    const [a, b, c, stranger] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol"), await signUp(app, "eve")];
    const g = await group(app, a, "g", [b, c]);
    const ids = await h.uploads(a, g, 2);
    expect(await h.album(stranger, g, { clientTxn: key(), attachmentIds: ids })).toEqual({ status: 404, json: { error: "not_found" } });
    expect((await h.album(a, g, { clientTxn: key(), attachmentIds: ids, replyToSeq: 999 })).status).toBe(400);
    expect((await h.album(a, g, { clientTxn: key(), text: "hi", attachmentIds: ids, mentions: [{ id: b.id, start: 0, length: 2 }] })).json).toEqual({ error: "bad_mentions" });
    expect(Object.values(await h.links(ids))).toEqual([null, null]);

    const typed = `@${b.handle}`;
    const said = await h.send(c, g, { clientTxn: key(), text: "quoted" });
    const sent = await h.album(a, g, { clientTxn: key(), text: `${typed} 看看`, attachmentIds: ids, replyToSeq: said.json.message.seq, mentions: [{ id: b.id, start: 0, length: typed.length }] });
    expect(sent.status, JSON.stringify(sent.json)).toBe(201);
    expect(sent.json.message.mentions).toEqual([{ id: b.id, start: 0, length: typed.length }]);
    expect(sent.json.message.replyTo).toMatchObject({ seq: said.json.message.seq, visible: true, text: "quoted" });
  });

  describe("the fingerprint: a repeated clientTxn returns the stored message only for the same request", () => {
    it("album: the same payload is a duplicate; changed text, ids (or their order), quote, or one picked mention dropped is 409 client_txn_reused, nothing stored", async () => {
      const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
      const g = await group(app, a, "g", [b, await signUp(app, "carol")]);
      const said = (await h.send(b, g, { clientTxn: key(), text: "first" })).json.message.seq as number;
      const [x, y, z] = (await h.uploads(a, g, 3)) as [string, string, string];
      const typed = `@${b.handle}`;
      const k = key();
      const payload = { clientTxn: k, text: `${typed} 看`, attachmentIds: [x, y], replyToSeq: said, mentions: [{ id: b.id, start: 0, length: typed.length }] };
      const first = await h.album(a, g, payload);
      expect(first.status).toBe(201);
      const stored = (await db.query("select client_fingerprint from messages where conversation_id = $1 and seq = $2", [g, first.json.message.seq])).rows[0];
      expect(isKeyed(stored.client_fingerprint, a.id, fingerprint(`${typed} 看`, [x, y], said, [[b.id, 0, typed.length]]))).toBe(true);
      // Kept with the service's key and the sender: not the hash itself, from which likely words could be found out.
      expect(stored.client_fingerprint).toMatch(/^1\.[\w-]{43}$/);
      expect(isKeyed(stored.client_fingerprint, b.id, fingerprint(`${typed} 看`, [x, y], said, [[b.id, 0, typed.length]]))).toBe(false);

      // The same request, ids and the mention's id in capitals: the same once parsed.
      const again = await h.album(a, g, { ...payload, attachmentIds: [x.toUpperCase(), y], mentions: [{ id: b.id.toUpperCase(), start: 0, length: typed.length }] });
      expect(again.status).toBe(200);
      expect(again.json.duplicate).toBe(true);
      expect(again.json.message.seq).toBe(first.json.message.seq);

      const before = await h.messages(g);
      const changed = [
        { ...payload, text: `${typed} 看看` },
        { ...payload, attachmentIds: [y, x] },
        { ...payload, attachmentIds: [x, z] },
        { ...payload, replyToSeq: undefined },
        { ...payload, mentions: [] },
        { ...payload, mentions: undefined },
      ];
      for (const body of changed) expect(await h.album(a, g, body), JSON.stringify(body)).toEqual({ status: 409, json: { error: "client_txn_reused" } });
      // The single-file route under the album's key: a different request too.
      expect(await h.send(a, g, { clientTxn: k, text: `${typed} 看`, attachmentId: z })).toEqual({ status: 409, json: { error: "client_txn_reused" } });
      expect(await h.messages(g)).toBe(before);
      expect((await h.links([z]))[z]).toBeNull();
    });

    it("a row stored without a fingerprint (older code) keeps today's answer: the stored message, whatever the retry carries", async () => {
      const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
      const { conversationId: dm } = await befriend(app, a, b);
      const ids = await h.uploads(a, dm, 2);
      const k = key();
      const first = await h.album(a, dm, { clientTxn: k, text: "one", attachmentIds: ids });
      await db.query("update messages set client_fingerprint = null where conversation_id = $1 and seq = $2", [dm, first.json.message.seq]);
      const other = await h.album(a, dm, { clientTxn: k, text: "two", attachmentIds: ids.slice().reverse() });
      expect(other.status).toBe(200);
      expect(other.json).toMatchObject({ duplicate: true, message: { seq: first.json.message.seq, caption: "one" } });

      const t = key();
      const text = await h.send(a, dm, { clientTxn: t, text: "plain" });
      await db.query("update messages set client_fingerprint = null where conversation_id = $1 and seq = $2", [dm, text.json.message.seq]);
      expect(await h.send(a, dm, { clientTxn: t, text: "edited" })).toMatchObject({ status: 200, json: { duplicate: true, message: { text: "plain" } } });
    });

    it("after `expired`, the same key with only the expired ids replaced is stored", async () => {
      const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
      const { conversationId: dm } = await befriend(app, a, b);
      const [old, kept] = (await h.uploads(a, dm, 2)) as [string, string];
      await h.backdate(old, 61);
      expect(await sweepOrphans({ db, blobs }, 60)).toBe(1);
      const k = key();
      expect((await h.album(a, dm, { clientTxn: k, text: "两个", attachmentIds: [old, kept] })).json).toEqual({ error: "attachment_unavailable", ids: [{ id: old, state: "expired" }] });
      const again = await h.upload(a, dm, "again.txt");
      const stored = await h.album(a, dm, { clientTxn: k, text: "两个", attachmentIds: [again, kept] });
      expect(stored.status).toBe(201);
      expect(stored.json.message.attachments.map((f: { id: string }) => f.id)).toEqual([again, kept]);
    });

    it("the attachmentId route stores today's body and a fingerprint of [text, [id], quote, mentions]; a text the same with []; a changed retry is 409", async () => {
      const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
      const { conversationId: dm } = await befriend(app, a, b);
      const [x, y] = (await h.uploads(a, dm, 2)) as [string, string];
      const k = key();
      const first = await h.send(a, dm, { clientTxn: k, text: "说明", attachmentId: x });
      expect(first.status).toBe(201);
      const row = (await db.query("select kind, body, client_fingerprint from messages where conversation_id = $1 and seq = $2", [dm, first.json.message.seq])).rows[0];
      expect(row.kind).toBe("file");
      expect(Object.keys(row.body).sort()).toEqual(["attachment", "text"]);
      expect(row.body.attachment).toMatchObject({ id: x, name: "f1.txt" });
      expect(isKeyed(row.client_fingerprint, a.id, fingerprint("说明", [x], null, []))).toBe(true);
      expect((await h.send(a, dm, { clientTxn: k, text: "说明", attachmentId: x.toUpperCase() })).json).toMatchObject({ duplicate: true });
      expect(await h.send(a, dm, { clientTxn: k, text: "说明", attachmentId: y })).toEqual({ status: 409, json: { error: "client_txn_reused" } });
      expect(await h.send(a, dm, { clientTxn: k, text: "说明!", attachmentId: x })).toEqual({ status: 409, json: { error: "client_txn_reused" } });
      expect(await h.album(a, dm, { clientTxn: k, text: "说明", attachmentIds: [x, y] })).toEqual({ status: 409, json: { error: "client_txn_reused" } });

      const t = key();
      const text = await h.send(a, dm, { clientTxn: t, text: "  hello  " });
      const kept = (await db.query("select client_fingerprint from messages where conversation_id = $1 and seq = $2", [dm, text.json.message.seq])).rows[0].client_fingerprint;
      expect(isKeyed(kept, a.id, fingerprint("hello", [], null, []))).toBe(true);
      expect((await h.send(a, dm, { clientTxn: t, text: "hello" })).json).toMatchObject({ duplicate: true });
      expect(await h.send(a, dm, { clientTxn: t, text: "hello", replyToSeq: 1 })).toEqual({ status: 409, json: { error: "client_txn_reused" } });
    });
  });

  describe("the album and the sweep", () => {
    it("a row a send holds is passed over by the sweep: its bytes and its row stay", async () => {
      const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
      const { conversationId: dm } = await befriend(app, a, b);
      const [x] = (await h.uploads(a, dm, 1)) as [string];
      await h.backdate(x, 61);
      const holder = holdThen(db, ["select 1 from attachments where id = $1 for update", [x]], ["select 1", []]);
      await holder.locked;
      try {
        expect(await sweepOrphans({ db, blobs }, 60)).toBe(0);
      } finally {
        holder.release();
        await holder.done;
      }
      expect(await h.count("select count(*) n from attachments where id = $1", [x])).toBe(1);
      expect(blobFiles()).toHaveLength(1);
    });

    it("a conversation a send holds is passed over, never waited for: the sweep retires the other conversation's row and returns; the next sweep takes the held one", async () => {
      const [a, b, c] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol")];
      const { conversationId: held } = await befriend(app, a, b);
      const { conversationId: free } = await befriend(app, a, c);
      const [x] = (await h.uploads(a, held, 1)) as [string];
      const [y] = (await h.uploads(a, free, 1)) as [string];
      await h.backdate(x, 61);
      await h.backdate(y, 61);
      // A send's lock (`lockForWrite`): the conversation's row `for update`, until its transaction ends.
      const holder = holdThen(db, ["select 1 from conversations where id = $1 for update", [held]], ["select 1", []]);
      await holder.locked;
      let swept: number | "waited";
      try {
        swept = await Promise.race([sweepOrphans({ db, blobs }, 60), new Promise<"waited">((r) => setTimeout(() => r("waited"), 10_000))]);
      } finally {
        holder.release();
        await holder.done;
      }
      expect(swept).toBe(1);
      expect(Object.keys(await h.links([x, y]))).toEqual([x]);
      expect(blobFiles()).toHaveLength(1);
      expect(await sweepOrphans({ db, blobs }, 60)).toBe(1);
      expect(await h.links([x, y])).toEqual({});
      expect(blobFiles()).toHaveLength(0);
    });

    it("an uploader whose row another transaction holds is passed over the same way, and retired once it is free", async () => {
      const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
      const { conversationId: dm } = await befriend(app, a, b);
      const [x] = (await h.uploads(a, dm, 1)) as [string];
      await h.backdate(x, 61);
      const holder = holdThen(db, ["select 1 from principals where id = $1 for update", [a.id]], ["select 1", []]);
      await holder.locked;
      let swept: number | "waited";
      try {
        swept = await Promise.race([sweepOrphans({ db, blobs }, 60), new Promise<"waited">((r) => setTimeout(() => r("waited"), 10_000))]);
      } finally {
        holder.release();
        await holder.done;
      }
      expect(swept).toBe(0);
      expect(Object.keys(await h.links([x]))).toEqual([x]);
      expect(await sweepOrphans({ db, blobs }, 60)).toBe(1);
      expect(blobFiles()).toHaveLength(0);
    });

    it("a send racing the sweep never links a row without bytes: the sweep retires it first, the send waits, then refuses it `expired` and stores nothing", async () => {
      const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
      const g = await group(app, a, "g", [b, await signUp(app, "carol")]);
      const [x, y] = (await h.uploads(a, g, 2)) as [string, string];
      await h.backdate(x, 61);
      const blobKey = (await db.query("select blob_key from attachments where id = $1", [x])).rows[0].blob_key as string;
      const before = await h.messages(g);

      // Pause the sweep inside its transaction, after it has locked x's row: another transaction holds x's blob record uncommitted.
      // The send then waits behind the sweep (for the conversation's row, which the sweep's tombstone share-locks first). Before
      // that order, this was a deadlock: the sweep held x and waited for the conversation the send held while waiting for x.
      const holder = holdThen(db, ["insert into pending_blobs (key) values ($1)", [blobKey]], ["select 1", []]);
      await holder.locked;
      const swept = sweepOrphans({ db, blobs }, 60);
      await someoneWaits(db, ["%pending_blobs%"]);
      const sent = h.album(a, g, { clientTxn: key(), attachmentIds: [x, y] });
      await someoneWaits(db, ["%from conversations%for no key update%", "%from attachments%for update%"]);
      holder.release();
      await holder.done;

      expect(await swept).toBe(1);
      expect(await sent).toEqual({ status: 400, json: { error: "attachment_unavailable", ids: [{ id: x, state: "expired" }] } });
      expect(await h.messages(g)).toBe(before);
      expect(await h.count("select count(*) n from attachments where id = $1", [x])).toBe(0);
      expect((await h.links([y]))[y]).toBeNull();
      expect(blobFiles()).not.toContain(blobKey);
    });
  });
});

describe("the album route, switched off (ATTACHMENTS_PER_MESSAGE=1)", () => {
  const { app, db } = useApp({ blobs, env: { ATTACHMENTS_PER_MESSAGE: "1" } });
  const h = helpers(app, db);

  it("409 albums_unavailable for any album, nothing stored or linked; one file still goes through today's route", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const ids = await h.uploads(a, dm, 3);
    const before = await h.messages(dm);
    expect(await h.album(a, dm, { clientTxn: key(), text: "两个", attachmentIds: ids.slice(0, 2) })).toEqual({ status: 409, json: { error: "albums_unavailable" } });
    expect(await h.album(a, dm, { clientTxn: key(), attachmentIds: ids.slice(0, 1) })).toEqual({ status: 409, json: { error: "albums_unavailable" } });
    expect(await h.messages(dm)).toBe(before);
    expect(Object.values(await h.links(ids))).toEqual([null, null, null]);
    expect((await h.send(a, dm, { clientTxn: key(), attachmentId: ids[2] })).status).toBe(201);
  });

  it("409 albums_unavailable before the body is read at all: a malformed JSON body, another content type, no body, a stranger — as a server without the route answers 404 to any", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const before = await h.messages(dm);
    const post = (headers: Record<string, string>, payload?: string) =>
      app.inject({ method: "POST", url: `/api/conversations/${dm}/albums`, headers: { cookie: a.cookie, ...headers }, ...(payload === undefined ? {} : { payload }) });
    const answers = [
      await post({ "content-type": "application/json" }, '{"clientTxn": "k1", "attachmentIds": ['),
      await post({ "content-type": "text/plain" }, "两个文件"),
      await post({}),
      await app.inject({ method: "POST", url: `/api/conversations/${dm}/albums`, headers: { "content-type": "application/json" }, payload: "{" }),
    ];
    expect(answers.map((r) => [r.statusCode, r.json()])).toEqual(answers.map(() => [409, { error: "albums_unavailable" }]));
    expect(await h.messages(dm)).toBe(before);
  });

  it("the fingerprint is held to with albums off too (§4.3, step 1, both routes): a changed repeat is 409, a same one a duplicate, a row without one keeps today's answer", async () => {
    const [a, b] = [await signUp(app, "alice"), await signUp(app, "bob")];
    const { conversationId: dm } = await befriend(app, a, b);
    const k = key();
    const first = await h.send(a, dm, { clientTxn: k, text: "once" });
    expect(first.status).toBe(201);
    const kept = (await db.query("select client_fingerprint from messages where conversation_id = $1 and seq = $2", [dm, first.json.message.seq])).rows[0].client_fingerprint;
    expect(isKeyed(kept, a.id, fingerprint("once", [], null, []))).toBe(true);
    expect(await h.send(a, dm, { clientTxn: k, text: "changed" })).toEqual({ status: 409, json: { error: "client_txn_reused" } });
    expect(await h.send(a, dm, { clientTxn: k, text: "once" })).toEqual({ status: 200, json: { duplicate: true, message: first.json.message } });
    expect(await h.messages(dm)).toBe(1);

    // File A sent, then file B under the same key: B is refused, not silently left unsent.
    const [fa, fb] = await h.uploads(a, dm, 2);
    const t = key();
    const sentA = await h.send(a, dm, { clientTxn: t, attachmentId: fa! });
    expect(sentA.status).toBe(201);
    expect(await h.send(a, dm, { clientTxn: t, attachmentId: fb! })).toEqual({ status: 409, json: { error: "client_txn_reused" } });
    expect(await h.links([fb!])).toEqual({ [fb!]: null });

    // An older row (no fingerprint) answers as before step 1, whatever the retry carries.
    await db.query("update messages set client_fingerprint = null where conversation_id = $1 and seq = $2", [dm, first.json.message.seq]);
    expect(await h.send(a, dm, { clientTxn: k, text: "changed" })).toEqual({ status: 200, json: { duplicate: true, message: first.json.message } });
    expect(await h.messages(dm)).toBe(2);
  });
});
