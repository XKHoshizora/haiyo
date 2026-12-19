import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { holdThen, someoneWaits } from "./helpers/locks.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

const blobDir = mkdtempSync(path.join(tmpdir(), "af-att-quota-"));
afterAll(() => rmSync(blobDir, { recursive: true, force: true }));
beforeEach(() => {
  for (const f of readdirSync(blobDir)) rmSync(path.join(blobDir, f), { force: true });
});

const QUOTA = 4096;
// A tiny quota, below the smallest per-file size `loadConfig` allows: set past its rules.
const { app, db } = useApp({
  blobs: fsBlobStore(blobDir),
  config: { attachmentQuotaBytes: QUOTA, attachmentMaxBytes: QUOTA, attachmentSiteQuotaBytes: 2 * QUOTA },
});

const QUOTA_REFUSAL = { error: "too_large", reason: "quota" };
const bytes = (n: number) => Buffer.alloc(n, 0x61);
const upload = async (who: Actor, conv: string, size: number) => {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename: "a.bin", type: "application/octet-stream", data: bytes(size) }]),
  });
  return { status: res.statusCode, json: JSON.parse(res.body) };
};
const stored = async (who: Actor) =>
  Number((await db.query("select coalesce(sum(size), 0) n from attachments where uploader_id = $1", [who.id])).rows[0].n);

describe("storage across the site", () => {
  it("accepts the last byte, then refuses another uploader before writing a blob", async () => {
    const [a, b, c] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol")];
    const { conversationId: dm } = await befriend(app, a, b);
    const g = await group(app, a, "team", [b, c]);
    expect((await upload(a, dm, QUOTA)).status).toBe(201);
    expect((await upload(b, dm, QUOTA - 1)).status).toBe(201);
    expect(await upload(c, g, 2)).toEqual({ status: 413, json: QUOTA_REFUSAL });
    expect((await upload(b, dm, 1)).status).toBe(201);
    expect(await stored(b)).toBe(QUOTA);
    expect(await stored(c)).toBe(0);
    const put = vi.spyOn(app.deps.blobs, "put");
    try {
      expect(await upload(c, g, 1)).toEqual({ status: 413, json: QUOTA_REFUSAL });
      expect(put).not.toHaveBeenCalled();
    } finally {
      put.mockRestore();
    }
    expect(readdirSync(blobDir)).toHaveLength(3);
    expect((await db.query("select 1 from pending_blobs")).rowCount).toBe(0);
  });

  it("two uploaders in different conversations cannot both take the last space", async () => {
    const [a, b, c] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol")];
    const { conversationId: dm } = await befriend(app, a, b);
    const g = await group(app, a, "team", [b, c]);
    expect((await upload(a, dm, QUOTA)).status).toBe(201);
    // Hold the site lock until both uploads have streamed and are waiting to count the same remaining space.
    const gate = holdThen(db, ["select pg_advisory_xact_lock($1::int, 0)", [0x617474]], ["select 1", []]);
    await gate.locked;
    const uploads = Promise.all([upload(b, dm, QUOTA), upload(c, g, QUOTA)]);
    try {
      await someoneWaits(db, ["%pg_advisory_xact_lock%"], 2);
    } finally {
      gate.release();
      await gate.done;
    }
    const results = await uploads;
    expect(results.map((r) => r.status).sort()).toEqual([201, 413]);
    expect(results.find((r) => r.status === 413)?.json).toEqual(QUOTA_REFUSAL);
    expect((await stored(b)) + (await stored(c))).toBe(QUOTA);
    expect(readdirSync(blobDir)).toHaveLength(2);
    expect((await db.query("select 1 from pending_blobs")).rowCount).toBe(0);
  });
});

describe("storage quota per uploader", () => {
  it("counts every upload, sent or not, across conversations; refuses what would exceed it with 413 quota and leaves no blob", async () => {
    const [a, b, c] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol")];
    const { conversationId: dm } = await befriend(app, a, b);
    const g = await group(app, a, "team", [b, c]);

    const first = await upload(a, dm, 2000);
    expect(first.status).toBe(201);
    const sent = await api(app, a, "POST", `/api/conversations/${dm}/messages`, { attachmentId: first.json.id, clientTxn: "q1" });
    expect(sent.status).toBe(201);
    expect((await upload(a, g, 2000)).status).toBe(201); // 4000 of 4096, in another conversation, unsent
    expect(readdirSync(blobDir)).toHaveLength(2);

    expect(await upload(a, g, 97)).toEqual({ status: 413, json: QUOTA_REFUSAL });
    expect(await upload(a, dm, 97)).toEqual({ status: 413, json: QUOTA_REFUSAL });
    expect(readdirSync(blobDir)).toHaveLength(2); // the refused bytes were deleted
    expect((await upload(a, dm, 96)).status).toBe(201); // exactly full is fine
    expect(await stored(a)).toBe(QUOTA);
    // Full: refused up front, before a byte is stored.
    expect(await upload(a, dm, 1)).toEqual({ status: 413, json: QUOTA_REFUSAL });
    expect(readdirSync(blobDir)).toHaveLength(3);

    // Someone else's quota is their own.
    expect((await upload(b, dm, 4000)).status).toBe(201);
  });

  it("concurrent uploads cannot exceed the quota together", async () => {
    const [a, b, c] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol")];
    const { conversationId: dm } = await befriend(app, a, b);
    const g = await group(app, a, "team", [b, c]);

    // Three at once (the most one principal may run): two fit, the third would exceed 4096.
    const results = await Promise.all([upload(a, dm, 1500), upload(a, g, 1500), upload(a, dm, 1500)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 413]);
    expect(results.filter((r) => r.status === 413).every((r) => r.json.reason === "quota")).toBe(true);
    expect(await stored(a)).toBe(3000);
    expect(readdirSync(blobDir)).toHaveLength(2);
  });
});
