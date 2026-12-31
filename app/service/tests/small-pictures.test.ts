import { randomUUID } from "node:crypto";
import http from "node:http";
import sharp, { type JpegOptions } from "sharp";
import { describe, expect, it, vi } from "vitest";
import { SMALL_MAX_BYTES } from "../src/attachments/small.ts";
import { removeAttachments, takeOutFiles } from "../src/messages/removed.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { GPS_MARK, jpegWithGainMap, jpegWithGps, plainPng, pngClaiming, twoFrameGif } from "./helpers/images.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { listen } from "./helpers/ws.ts";

/** A chat's pictures small enough for a grid (docs/design/2026-12-31-find-in-chat.md, How 3). */

const { blobs, probe } = useProbeBlobs("af-small-");
const logged: string[] = [];
const { app, db } = useApp({ blobs, logStream: { write: (line: string) => void logged.push(line) } });

const small = async (who: Actor | null, id: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") => {
  const r = await app.inject({ method, url: `/api/pictures/${id}/small`, headers: { ...(who ? { cookie: who.cookie } : {}), ...headers } });
  return { status: r.statusCode, headers: r.headers, bytes: r.rawPayload, json: () => r.json() };
};
async function upload(who: Actor, conv: string, data: Buffer | string, filename: string): Promise<string> {
  const r = await app.inject({
    method: "POST", url: `/api/conversations/${conv}/attachments`, headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id;
}
async function send(who: Actor, conv: string, data: Buffer | string, filename = "a.png"): Promise<{ id: string; seq: number }> {
  const id = await upload(who, conv, data, filename);
  const r = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: id, clientTxn: randomUUID() });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { id, seq: r.json.message.seq };
}
const keyOf = async (id: string): Promise<string> => (await db.query<{ blob_key: string }>("select blob_key from attachments where id = $1", [id])).rows[0]!.blob_key;
/** What is read from the store from here on. */
const reads = (): string[] => (probe.gets = []);
async function pair() {
  const [alice, bob] = [await signUp(app, "alice"), await signUp(app, "bob")];
  const { conversationId: dm } = await befriend(app, alice, bob);
  return { alice, bob, dm };
}
/** Reads of the store that wait until they are let go, in the order they began. */
function heldReads() {
  const waiting: Array<() => void> = [];
  probe.beforeGet = () => new Promise<void>((go) => void waiting.push(go));
  return {
    begun: () => probe.gets,
    letGo: (n = waiting.length) => waiting.splice(0, n).forEach((go) => go()),
    open: () => {
      probe.beforeGet = undefined;
      waiting.splice(0).forEach((go) => go());
    },
  };
}

describe("what it is", () => {
  it("a WebP of at most 320 pixels a side, upright, the first frame, with nothing the file said of itself; a small one stays as large as it is", async () => {
    const { alice, bob, dm } = await pair();
    for (const [data, name, width, height] of [
      [await plainPng(1200, 600), "a.png", 320, 160],
      [await plainPng(300, 900), "b.png", 107, 320],
      [await plainPng(40, 20), "c.png", 40, 20],
      [await twoFrameGif(), "d.gif", null, null],
    ] as Array<[Buffer, string, number | null, number | null]>) {
      const { id } = await send(alice, dm, data, name);
      const r = await small(bob, id);
      expect([name, r.status, r.headers["content-type"], r.headers["cache-control"], r.headers["x-content-type-options"], r.headers["content-security-policy"], r.headers["content-length"]])
        .toEqual([name, 200, "image/webp", "private, no-cache", "nosniff", "sandbox; default-src 'none'", String(r.bytes.length)]);
      const meta = await sharp(r.bytes).metadata();
      expect([name, meta.format, meta.pages ?? 1, meta.exif]).toEqual([name, "webp", 1, undefined]);
      if (width !== null) expect([name, meta.width, meta.height]).toEqual([name, width, height]);
    }
    // (The blob as a phone would have sent it, whatever the upload takes out.)
    const { id } = await send(alice, dm, await jpegWithGps(800, 400), "e.jpg");
    await app.deps.blobs.put(await keyOf(id), await jpegWithGps(800, 400));
    const r = await small(bob, id);
    expect(r.status).toBe(200);
    expect(r.bytes.includes(GPS_MARK)).toBe(false);
    expect(Math.max((await sharp(r.bytes).metadata()).width!, (await sharp(r.bytes).metadata()).height!)).toBe(320);
  });

  it("a caller who has it is told so after the question whether they may, and before a byte is read", async () => {
    const { alice, bob, dm } = await pair();
    const outsider = await signUp(app, "outsider");
    const { id } = await send(alice, dm, await plainPng(400, 400));
    const etag = String((await small(bob, id)).headers.etag);
    expect(etag).toMatch(/^"[^"]+"$/);
    expect(etag).toContain(id);
    const read = reads();
    for (const said of [etag, `W/${etag}`, `"other", ${etag}`, `W/"other",W/${etag}`]) {
      const r = await small(bob, id, { "if-none-match": said });
      expect([said, r.status, r.headers.etag, r.headers["cache-control"], r.bytes.length]).toEqual([said, 304, etag, "private, no-cache", 0]);
    }
    expect((await small(outsider, id, { "if-none-match": etag })).status).toBe(404);
    expect(read).toEqual([]);
    expect((await small(bob, id, { "if-none-match": '"other"' })).status).toBe(200);
    expect(read).toHaveLength(1);
    // Nothing answers what only the head is asked of: the picture would be made to send nothing.
    expect((await small(bob, id, {}, "HEAD")).status).toBe(404);
    expect(read).toHaveLength(1);
  });
});

describe("who may", () => {
  it("whoever may see the picture now, by its own route's rule; everybody else, and for what is no picture in a chat, the one 404", async () => {
    const [alice, bob, carol, outsider] = [await signUp(app, "alice"), await signUp(app, "bob"), await signUp(app, "carol"), await signUp(app, "outsider")];
    const { conversationId: dm } = await befriend(app, alice, bob);
    await befriend(app, alice, carol);
    await befriend(app, alice, outsider);
    const g = await group(app, alice, "饭搭子", [bob, outsider]);
    const { id, seq } = await send(alice, g, await plainPng(400, 400));
    await api(app, alice, "POST", `/api/conversations/${g}/members`, { principalId: carol.id });
    await api(app, alice, "DELETE", `/api/conversations/${g}/members/${outsider.id}`);
    const unsent = await upload(alice, g, await plainPng(400, 400), "unsent.png");
    const file = await send(alice, g, "words", "a.txt");
    const statuses = async (picture: string) => [await small(alice, picture), await small(bob, picture), await small(carol, picture), await small(outsider, picture), await small(null, picture)].map((r) => r.status);
    expect(await statuses(id)).toEqual([200, 200, 404, 404, 401]);
    expect(await statuses(unsent)).toEqual([404, 404, 404, 404, 401]);
    expect(await statuses(file.id)).toEqual([404, 404, 404, 404, 401]);
    expect(await statuses(randomUUID())).toEqual([404, 404, 404, 404, 401]);
    expect((await small(bob, id.toUpperCase())).status).toBe(200);
    expect((await small(carol, id)).json()).toEqual({ error: "not_found" });
    expect((await small(alice, "a")).status).toBe(400);
    // Passed on, it is a picture of the other chat too, for whoever is there.
    expect((await api(app, bob, "POST", `/api/conversations/${dm}/forwards`, { from: g, seqs: [seq], clientTxn: randomUUID() })).status).toBe(201);
    const there = (await db.query<{ id: string }>("select id from attachments where conversation_id = $1", [dm])).rows[0]!.id;
    expect(await statuses(there)).toEqual([200, 200, 404, 404, 401]);
  });

  it("none once the message is taken back, or an operator took the picture out: not to a caller who has it either", async () => {
    const { alice, bob, dm } = await pair();
    const [first, second] = [await send(alice, dm, await plainPng(400, 400)), await send(alice, dm, await plainPng(400, 400))];
    const etags = [String((await small(bob, first.id)).headers.etag), String((await small(bob, second.id)).headers.etag)];
    expect((await api(app, alice, "POST", `/api/conversations/${dm}/messages/${first.seq}/recall`, {})).status).toBe(200);
    const message = (await db.query<{ id: string }>("select id::text from messages where conversation_id = $1 and seq = $2", [dm, second.seq])).rows[0]!.id;
    await db.query("update messages set body = jsonb_set(body, '{text}', to_jsonb($2::text)) where id = $1", [message, "看"]);
    // (As the operator's command does: admin/commands/reports.ts.)
    await db.tx(async (t) => {
      expect(await takeOutFiles(t, message, [second.id])).toMatchObject({ seq: second.seq });
      await removeAttachments(t, message, [second.id]);
    });
    for (const [i, { id }] of [first, second].entries()) {
      for (const who of [alice, bob]) expect([(await small(who, id)).status, (await small(who, id, { "if-none-match": etags[i]! })).status]).toEqual([404, 404]);
    }
  });
});

describe("a photo of more pixels than a picture may have elsewhere", () => {
  /** A photo of one colour as a phone writes it, held upright (EXIF orientation 6). */
  const photo = (width: number, height: number, how: JpegOptions = {}) =>
    sharp({ create: { width, height, channels: 3, background: "#ff0000" } }).withMetadata({ orientation: 6 }).jpeg(how).toBuffer();

  it("a JPEG has one, turned upright, up to 120 megapixels", async () => {
    const { alice, bob, dm } = await pair();
    for (const [width, height] of [[8064, 6048], [12_000, 9000]] as const) {
      const got = await small(bob, (await send(alice, dm, await photo(width, height), "a.jpg")).id);
      expect(got.status).toBe(200);
      const meta = await sharp(got.bytes).metadata();
      expect([meta.format, meta.width, meta.height]).toEqual(["webp", 240, 320]);
    }
    expect((await small(bob, (await send(alice, dm, await photo(12_100, 10_000), "a.jpg")).id)).status).toBe(413);
  });

  it("not one that has to be held whole to be decoded: of another format, progressive, or with a gain map, for its header does not tell", async () => {
    const { alice, bob, dm } = await pair();
    const heavy = [await plainPng(8064, 6048), await photo(8064, 6048, { progressive: true })];
    for (const data of heavy) expect((await small(bob, (await send(alice, dm, data)).id)).status).toBe(413);
    // (An upload loses its gain map with the rest of what follows the picture, unless its structure could not be read.)
    const mapped = await jpegWithGainMap(await photo(8064, 6048, { progressive: true }));
    const meta = await sharp(mapped, { limitInputPixels: false }).metadata();
    expect([meta.gainMap !== undefined, meta.isProgressive]).toEqual([true, false]);
    const { id } = await send(alice, dm, await plainPng(40, 40));
    await app.deps.blobs.put(await keyOf(id), mapped);
    expect((await small(bob, id)).status).toBe(413);
    // Of a size every picture may have, each has one.
    const usual = await send(alice, dm, await plainPng(40, 40));
    await app.deps.blobs.put(await keyOf(usual.id), await jpegWithGainMap(await photo(4000, 3000, { progressive: true })));
    expect((await small(bob, usual.id)).status).toBe(200);
  });
});

describe("one that cannot be made", () => {
  it("is an error, and is not tried again: a damaged picture, one of too many pixels, one too large to be read", async () => {
    const { alice, bob, dm } = await pair();
    const [damaged, huge, heavy] = [await send(alice, dm, await plainPng(40, 40)), await send(alice, dm, await plainPng(41, 40)), await send(alice, dm, await plainPng(42, 40))];
    await app.deps.blobs.put(await keyOf(damaged.id), (await plainPng(400, 400)).subarray(0, 60));
    await app.deps.blobs.put(await keyOf(huge.id), pngClaiming(10_000, 10_000));
    await db.query("update attachments set size = $2 where id = $1", [heavy.id, SMALL_MAX_BYTES + 1]);
    const read = reads();
    for (let i = 0; i < 3; i++) {
      for (const [{ id }, status, error] of [[damaged, 422, "damaged"], [huge, 413, "too_big"], [heavy, 413, "too_big"]] as const) {
        const r = await small(i === 1 ? alice : bob, id);
        expect([r.status, r.json(), r.headers.etag, r.headers["cache-control"]]).toEqual([status, { error }, undefined, "no-store"]);
      }
    }
    expect(read).toEqual([await keyOf(damaged.id), await keyOf(huge.id)]);
  });

  it("one whose file is gone is 404 and logged; a store that fails is asked again the next time", async () => {
    const { alice, bob, dm } = await pair();
    const [gone, late] = [await send(alice, dm, await plainPng(40, 40)), await send(alice, dm, await plainPng(400, 40))];
    await app.deps.blobs.delete(await keyOf(gone.id));
    logged.length = 0;
    expect((await small(bob, gone.id)).status).toBe(404);
    expect(logged.filter((l) => l.includes("the blob of a sent attachment is missing") && l.includes(gone.id))).toHaveLength(1);
    probe.beforeGet = () => {
      throw Object.assign(new Error("simulated blob store outage"), { code: "EIO" });
    };
    expect((await small(bob, late.id)).status).toBe(500);
    probe.beforeGet = undefined;
    expect((await small(bob, late.id)).status).toBe(200);
  });
});

describe("whose turn it is", () => {
  it("two are made at once on the whole site, and somebody with many waits behind somebody with one", async () => {
    const { alice, bob, dm } = await pair();
    const pictures: string[] = [];
    for (let i = 0; i < 5; i++) pictures.push((await send(alice, dm, await plainPng(400, 400))).id);
    const his = (await send(bob, dm, await plainPng(400, 400))).id;
    reads();
    const held = heldReads();
    const all = pictures.map((id) => small(alice, id));
    await vi.waitFor(() => expect(held.begun()).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 100));
    expect(held.begun()).toHaveLength(2);
    all.push(small(bob, his));
    await new Promise((r) => setTimeout(r, 100));
    held.letGo(1);
    await vi.waitFor(() => expect(held.begun()).toHaveLength(3));
    expect(held.begun()[2]).toBe(await keyOf(his));
    held.open();
    expect((await Promise.all(all)).map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(held.begun()).toHaveLength(6);
  });

  it("nothing more is made for a caller who left, and their turn goes to the next", async () => {
    const { alice, bob, dm } = await pair();
    const pictures: string[] = [];
    for (let i = 0; i < 5; i++) pictures.push((await send(alice, dm, await plainPng(400, 400))).id);
    reads();
    const held = heldReads();
    const { port } = await listen(app);
    const asked = pictures.map((id) => {
      const req = http.get({ host: "127.0.0.1", port, path: `/api/pictures/${id}/small`, headers: { cookie: alice.cookie }, agent: false });
      req.on("error", () => {});
      return req;
    });
    await vi.waitFor(() => expect(held.begun()).toHaveLength(2));
    // (Long enough for the other three to have come to the queue. They leave first, so that no turn comes to one who is just leaving.)
    await new Promise((r) => setTimeout(r, 300));
    const keys = await Promise.all(pictures.map(keyOf));
    const underWay = asked.filter((_, i) => held.begun().includes(keys[i]!));
    expect(underWay).toHaveLength(2);
    for (const req of asked) if (!underWay.includes(req)) req.destroy();
    await new Promise((r) => setTimeout(r, 200));
    for (const req of underWay) req.destroy();
    // The two reads under way hang on, and hold nobody up.
    const next = small(bob, pictures[4]!);
    await vi.waitFor(() => expect(held.begun()).toHaveLength(3));
    expect(held.begun()[2]).toBe(await keyOf(pictures[4]!));
    held.open();
    expect((await next).status).toBe(200);
    expect(held.begun()).toHaveLength(3);
  });

  it("a picture taken back while its caller waits for their turn is not given, nor looked for", async () => {
    const { alice, bob, dm } = await pair();
    const sent: Array<{ id: string; seq: number }> = [];
    for (let i = 0; i < 3; i++) sent.push(await send(alice, dm, await plainPng(400, 400)));
    reads();
    const held = heldReads();
    const all = sent.map(({ id }) => small(bob, id));
    await vi.waitFor(() => expect(held.begun()).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 200));
    const waiting = (await Promise.all(sent.map(async ({ id, seq }) => ({ seq, key: await keyOf(id) })))).filter(({ key }) => !held.begun().includes(key));
    expect(waiting).toHaveLength(1);
    logged.length = 0;
    expect((await api(app, alice, "POST", `/api/conversations/${dm}/messages/${waiting[0]!.seq}/recall`, {})).status).toBe(200);
    held.open();
    expect((await Promise.all(all)).map((r) => r.status).sort()).toEqual([200, 200, 404]);
    expect(held.begun()).toHaveLength(2);
    expect(logged.filter((l) => l.includes("is missing"))).toEqual([]);
  });
});
