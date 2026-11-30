import { describe, expect, it } from "vitest";
import { insertMessage, type AttachmentRef } from "../src/messages/model.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * The sender's lookup (design 2026-12-01 §4.3, S20): `GET /api/conversations/:id/sent/:clientTxn` answers `{message}` — the
 * caller's own message sent there with that `clientTxn`, as they read it now — or 404, alike for every other case: no such send,
 * someone else's, another conversation's, one they can no longer read. A client asks it before giving a draft back after a lost answer.
 */
const { app, db } = useApp({ agentWorker: false });

const sentBy = (who: Actor, conv: string, key: string) => api(app, who, "GET", `/api/conversations/${conv}/sent/${key}`);
const send = async (who: Actor, conv: string, text: string, clientTxn: string) => {
  const res = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn });
  expect(res.status).toBe(201);
  return res.json.message;
};

describe("the sender's lookup by clientTxn", () => {
  it("the sender finds their message, exactly as they read it; a repeat of the send is the same message", async () => {
    const [mia, bob, cat] = [await signUp(app, "mia"), await signUp(app, "bob"), await signUp(app, "cat")];
    const g = await group(app, mia, "读书会", [bob, cat]);
    const sent = await send(mia, g, "周六见", "k3J-lost_1");
    const found = await sentBy(mia, g, "k3J-lost_1");
    expect(found.status).toBe(200);
    expect(found.json).toEqual({ message: (await api(app, mia, "GET", `/api/conversations/${g}/messages/${sent.seq}`)).json.message });
    expect(found.json.message).toEqual(sent);
  });

  it("a one-file message sent through today's route is found exactly as its send answered and as it is read", async () => {
    const [mia, bob, cat] = [await signUp(app, "mia"), await signUp(app, "bob"), await signUp(app, "cat")];
    const g = await group(app, mia, "读书会", [bob, cat]);
    const up = await app.inject({
      method: "POST",
      url: `/api/conversations/${g}/attachments`,
      headers: { cookie: mia.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "单个.txt", type: "text/plain", data: "one" }]),
    });
    expect(up.statusCode).toBe(201);
    const res = await api(app, mia, "POST", `/api/conversations/${g}/messages`, { text: "一个文件", attachmentId: up.json().id, clientTxn: "one-file-1" });
    expect(res.status).toBe(201);
    const found = await sentBy(mia, g, "one-file-1");
    expect(found.json).toEqual({ message: res.json.message });
    expect(found.json.message).toEqual((await api(app, mia, "GET", `/api/conversations/${g}/messages/${res.json.message.seq}`)).json.message);
    expect([found.json.message.attachment.name, "attachments" in found.json.message, "caption" in found.json.message]).toEqual(["单个.txt", false, false]);
  });

  it("an album sent with a key is found as an album", async () => {
    const [mia, bob, cat] = [await signUp(app, "mia"), await signUp(app, "bob"), await signUp(app, "cat")];
    const g = await group(app, mia, "读书会", [bob, cat]);
    const files = [1, 2].map((k): AttachmentRef => ({ id: `0f000000-0000-4000-8000-00000000000${k}`, name: `${k}.txt`, size: 1, inline: false })) as [AttachmentRef, AttachmentRef];
    await db.tx((t) => insertMessage(t, g, mia.id, "file", { text: "两个", attachments: files }, "album-key-1"));
    const found = (await sentBy(mia, g, "album-key-1")).json.message;
    expect([found.caption, found.attachments.length, found.text]).toEqual(["两个", 2, "两个（共 2 个附件，刷新页面查看全部）"]);
  });

  it("404 alike: another member asking with the sender's key, a key nobody sent, the key in another conversation, a stranger, the sender after leaving", async () => {
    const [mia, bob, cat, sam] = [await signUp(app, "mia"), await signUp(app, "bob"), await signUp(app, "cat"), await signUp(app, "sam")];
    const g = await group(app, mia, "读书会", [bob, cat]);
    const dm = (await befriend(app, mia, sam)).conversationId;
    await send(bob, g, "我来了", "bob-key-1");
    await send(mia, dm, "私聊", "mia-dm-1");
    const notFound = { status: 404, json: { error: "not_found" } };
    expect(await sentBy(mia, g, "bob-key-1")).toMatchObject(notFound);
    expect(await sentBy(bob, g, "never-sent")).toMatchObject(notFound);
    expect(await sentBy(mia, g, "mia-dm-1")).toMatchObject(notFound);
    expect(await sentBy(sam, g, "bob-key-1")).toMatchObject(notFound);
    expect((await sentBy(bob, g, "bob-key-1")).status).toBe(200);
    expect((await api(app, bob, "DELETE", `/api/conversations/${g}/members/${bob.id}`)).status).toBe(200);
    expect(await sentBy(bob, g, "bob-key-1")).toMatchObject(notFound);
    // Added again: the message is from before his new stay, so he cannot read it, and neither can he find it.
    expect((await api(app, mia, "POST", `/api/conversations/${g}/members`, { principalId: bob.id })).status).toBe(201);
    expect(await sentBy(bob, g, "bob-key-1")).toMatchObject(notFound);
  });

  it("a key no send could carry is refused as a malformed request", async () => {
    const [mia, bob, cat] = [await signUp(app, "mia"), await signUp(app, "bob"), await signUp(app, "cat")];
    const g = await group(app, mia, "读书会", [bob, cat]);
    expect((await sentBy(mia, g, "a".repeat(65))).status).toBe(400);
    expect((await sentBy(mia, g, "has.dot")).status).toBe(400);
  });
});
