import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { S3Client } from "@aws-sdk/client-s3";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { createBlobStore, ERASURE_LIST_KEY, fsBlobStore, isMissingBlob, s3BlobStore, type RawBlobStore } from "../src/attachments/blob.ts";
import { loadConfig } from "../src/config.ts";
import { FILE_UNOPENED, lockedFiles } from "../src/words/files.ts";
import { onUnopened, parseTextKeys, useTextKeys } from "../src/words/lock.ts";
import { TEST_TEXT_KEYS } from "./helpers/text-keys.ts";

/** Files as they lie and as they are read (src/words/files.ts), on a disk of the test's own. */
const PIECE = 64 * 1024;
const LOCKED_PIECE = PIECE + 16;
const HEADER = 28;
const dir = mkdtempSync(path.join(tmpdir(), "af-locked-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const disk = fsBlobStore(dir);
/** The disk as S3 behaves: a range that is not wholly there is refused. It notes what was asked of it. */
const asked: Array<string> = [];
const strict: RawBlobStore = {
  ...disk,
  async get(key, range) {
    if (range) {
      const { size } = await disk.start(key, 1);
      if (range.end >= size || range.start > range.end) throw new Error(`the range ${range.start}-${range.end} is not within ${size}`);
    }
    asked.push(range ? `${range.start}-${range.end}` : "whole");
    return disk.get(key, range);
  },
};
const files = lockedFiles(strict, { lock: true, readable: [ERASURE_LIST_KEY] });
const reading = lockedFiles(strict, { lock: false, readable: [ERASURE_LIST_KEY] });

const lies = (key: string): Buffer => readFileSync(path.join(dir, key));
const lay = (key: string, bytes: Buffer): void => writeFileSync(path.join(dir, key), bytes);
const read = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
};
const SIZES = [0, 1, HEADER, PIECE - 1, PIECE, PIECE + 1, 2 * PIECE, 3 * PIECE + 5];

beforeEach(() => void (asked.length = 0));
afterEach(() => {
  for (const f of readdirSync(dir)) rmSync(path.join(dir, f), { force: true });
  useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
  onUnopened(null);
});

it("a file of any size comes back as it went in, from a buffer or a stream in any pieces; what lies on the disk is not it, and its size is told as its own", async () => {
  for (const size of SIZES) {
    const bytes = randomBytes(size);
    const cuts = [bytes.subarray(0, 7), bytes.subarray(7, 70_000), bytes.subarray(70_000)].filter((b) => b.length > 0);
    expect(await files.put("att-a", bytes)).toEqual({ size });
    expect(await files.put("att-b", Readable.from(cuts))).toEqual({ size });
    for (const key of ["att-a", "att-b"]) {
      expect((await read(await files.get(key))).equals(bytes)).toBe(true);
      expect((await read(await reading.get(key))).equals(bytes)).toBe(true);
      expect(lies(key).length).toBe(HEADER + size + 16 * Math.max(1, Math.ceil(size / PIECE)));
      if (size >= 32) expect(lies(key).includes(bytes.subarray(0, 32))).toBe(false);
    }
    expect(lies("att-a").equals(lies("att-b"))).toBe(false);
    await files.delete("att-a");
    await files.delete("att-b");
  }
});

it("a range is one exact range of what is stored, within it, and gives exactly the bytes asked for", async () => {
  // (In memory: every pair of ends, and a busy disk takes its time over each.)
  let stored: Buffer = Buffer.alloc(0);
  const within = (r: { start: number; end: number }) => {
    if (r.end >= stored.length || r.start > r.end) throw new Error(`the range ${r.start}-${r.end} is not within ${stored.length}`);
    asked.push(`${r.start}-${r.end}`);
    return stored.subarray(r.start, r.end + 1);
  };
  const files = lockedFiles({
    put: async (_, body) => ({ size: (stored = await read(body as Readable)).length }),
    get: async (_, range) => Readable.from([within(range ?? { start: 0, end: stored.length - 1 })]),
    start: async (_, n) => ({ bytes: stored.subarray(0, n), size: stored.length }),
    delete: async () => {},
  }, { lock: true, readable: [] });
  for (const size of SIZES.filter((s) => s > 0)) {
    const bytes = randomBytes(size);
    await files.put("att-r", bytes);
    const ends = [0, 1, PIECE - 1, PIECE, PIECE + 1, 2 * PIECE - 1, size - 2, size - 1].filter((n) => n >= 0 && n < size);
    for (const start of ends) {
      for (const end of ends.filter((e) => e >= start)) {
        asked.length = 0;
        expect((await read(await files.get("att-r", { start, end }))).equals(bytes.subarray(start, end + 1))).toBe(true);
        const [first, last] = [Math.floor(start / PIECE), Math.floor(end / PIECE)];
        expect(asked).toEqual([`${HEADER + first * LOCKED_PIECE}-${Math.min(stored.length, HEADER + (last + 1) * LOCKED_PIECE) - 1}`]);
      }
    }
    await expect(files.get("att-r", { start: 0, end: size })).rejects.toThrow("not within the stored file");
  }
});

it("a file from before is read as it is, whole and in ranges, also one shorter than a header, and an empty one", async () => {
  for (const size of [0, 1, HEADER - 1, HEADER, 100_000]) {
    const bytes = randomBytes(size);
    lay("att-old", bytes);
    expect((await read(await files.get("att-old"))).equals(bytes)).toBe(true);
    if (size > 0) expect((await read(await files.get("att-old", { start: size >> 1, end: size - 1 }))).equals(bytes.subarray(size >> 1))).toBe(true);
  }
  for (const range of [undefined, { start: 0, end: 1 }]) await expect(files.get("att-none", range)).rejects.toSatisfy(isMissingBlob);
});

it("a piece that was moved, repeated, changed or cut off does not open, nor a file under another name or with another key; the log hears a number and a count", async () => {
  const said: Array<[number, number]> = [];
  const bytes = randomBytes(3 * PIECE + 5);
  await files.put("att-x", bytes);
  const whole = lies("att-x");
  const piece = (n: number) => whole.subarray(HEADER + n * LOCKED_PIECE, HEADER + (n + 1) * LOCKED_PIECE);
  const header = whole.subarray(0, HEADER);
  const flipped = Buffer.from(whole);
  flipped[HEADER + LOCKED_PIECE + 9]! ^= 1;
  const broken: Record<string, Buffer> = {
    moved: Buffer.concat([header, piece(1), piece(0), piece(2), piece(3)]),
    repeated: Buffer.concat([header, piece(0), piece(0), piece(2), piece(3)]),
    changed: flipped,
    "cut at a piece's end": whole.subarray(0, HEADER + 2 * LOCKED_PIECE),
    "cut in a piece": whole.subarray(0, whole.length - 1),
    "cut to its header": header,
  };
  for (const [what, stored] of Object.entries(broken)) {
    lay("att-x", stored);
    await expect(files.get("att-x").then(read), what).rejects.toMatchObject({ code: FILE_UNOPENED });
  }
  lay("att-x", broken.moved!);
  await expect(files.get("att-x", { start: PIECE + 1, end: PIECE + 2 }).then(read)).rejects.toMatchObject({ code: FILE_UNOPENED });
  // Somebody uploads the bytes of a stolen file as their own: stored under another name, they open for nobody.
  lay("att-y", whole);
  await expect(files.get("att-y").then(read)).rejects.toMatchObject({ code: FILE_UNOPENED });

  lay("att-x", whole);
  onUnopened((key, n) => said.push([key, n]));
  useTextKeys(parseTextKeys(`1:${Buffer.alloc(32, "z").toString("base64")}`));
  await expect(files.get("att-x").then(read)).rejects.toMatchObject({ code: FILE_UNOPENED });
  useTextKeys(parseTextKeys(`2:${Buffer.alloc(32, "z").toString("base64")}`));
  await expect(files.get("att-x", { start: 0, end: 0 }).then(read)).rejects.toMatchObject({ code: FILE_UNOPENED });
  expect(said).toEqual([[1, 1]]);
});

it("an upload that breaks off, or is cut by its signal, leaves nothing and ends its source", async () => {
  const failing = Readable.from((async function* () {
    yield randomBytes(PIECE + 3);
    throw new Error("the line went dead");
  })());
  await expect(files.put("att-f", failing)).rejects.toThrow("the line went dead");
  const slow = new Readable({ read() {} });
  slow.push(randomBytes(100));
  const cut = new AbortController();
  const put = files.put("att-s", slow, { signal: cut.signal });
  setTimeout(() => cut.abort(), 20);
  await expect(put).rejects.toThrow(/abort/i);
  expect(slow.destroyed).toBe(true);
  expect(readdirSync(dir)).toEqual([]);
});

it("a reader who goes away ends the reading of the disk", async () => {
  await files.put("att-g", randomBytes(5 * PIECE));
  for (const range of [undefined, { start: 10, end: 4 * PIECE }]) {
    let source: Readable | null = null;
    const watched = lockedFiles({ ...disk, get: async (k, r) => (source = await disk.get(k, r)) }, { lock: true, readable: [] });
    const out = await watched.get("att-g", range);
    await new Promise((resolve) => out.once("data", resolve));
    out.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(source!.destroyed).toBe(true);
  }
});

it("relocking locks an old file in its place, once, and again under a new key; the erasure list is never locked; a file that is gone is nothing", async () => {
  for (const size of [0, 10, PIECE, 2 * PIECE + 9]) {
    const bytes = randomBytes(size);
    lay("att-o", bytes);
    expect(await files.relock("att-o")).toBe(true);
    expect(lies("att-o").length).toBeGreaterThan(size);
    expect((await read(await files.get("att-o"))).equals(bytes)).toBe(true);
    expect(await files.relock("att-o")).toBe(false);
    const first = lies("att-o");
    useTextKeys(parseTextKeys(`${TEST_TEXT_KEYS},2:${Buffer.alloc(32, "n").toString("base64")}`));
    expect(await files.relock("att-o")).toBe(true);
    expect(lies("att-o").equals(first)).toBe(false);
    useTextKeys(parseTextKeys(`2:${Buffer.alloc(32, "n").toString("base64")}`));
    expect((await read(await files.get("att-o"))).equals(bytes)).toBe(true);
    useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
  }
  await files.put(ERASURE_LIST_KEY, Buffer.from("an-id\n"));
  expect(await files.relock(ERASURE_LIST_KEY)).toBe(false);
  expect(lies(ERASURE_LIST_KEY).toString()).toBe("an-id\n");
  expect(await files.relock("att-none")).toBe(false);
  expect(readdirSync(dir).filter((f) => f.endsWith(".part"))).toEqual([]);
});

it("an old file that cannot be read to its end stays as it is: it is somebody's only copy", async () => {
  const bytes = randomBytes(2 * PIECE);
  lay("att-o", bytes);
  const short = lockedFiles({ ...disk, get: async () => Readable.from([bytes.subarray(0, PIECE)]) }, { lock: true, readable: [] });
  await expect(short.relock("att-o")).rejects.toThrow("stays as it is");
  const torn = lockedFiles({ ...disk, get: async () => Readable.from((async function* () { yield bytes.subarray(0, 9); throw new Error("torn"); })()) }, { lock: true, readable: [] });
  await expect(torn.relock("att-o")).rejects.toThrow("torn");
  expect(lies("att-o").equals(bytes)).toBe(true);
  // One that does not open under the keys there are is not written over either.
  await files.put("att-l", bytes);
  const locked = lies("att-l");
  useTextKeys(parseTextKeys(`2:${Buffer.alloc(32, "n").toString("base64")}`));
  await expect(files.relock("att-l")).rejects.toMatchObject({ code: FILE_UNOPENED });
  expect(lies("att-l").equals(locked)).toBe(true);
});

it("an old file that is locked between the two looks of a ranged read is still read right", async () => {
  const bytes = randomBytes(PIECE + 50);
  lay("att-m", bytes);
  let once = true;
  const raced = lockedFiles({
    ...strict,
    async get(key, range) {
      if (range && once) {
        once = false;
        await files.relock(key);
      }
      return strict.get(key, range);
    },
  }, { lock: true, readable: [] });
  expect((await read(await raced.get("att-m", { start: 5, end: PIECE + 9 }))).equals(bytes.subarray(5, PIECE + 10))).toBe(true);
});

it("S3: a small first look tells the size, by a 206, by a service that sends the whole object, and for an empty object", async () => {
  const object = randomBytes(5000);
  const store = (answer: (range: string | undefined) => Record<string, unknown>) => {
    const client = new S3Client({ region: "r", endpoint: "http://s3.test", credentials: { accessKeyId: "k", secretAccessKey: "s" } });
    client.middlewareStack.add(() => async (args) => ({ output: answer((args.input as { Range?: string }).Range) }) as any, { step: "initialize", name: "answered" });
    return s3BlobStore({ endpoint: "http://s3.test", region: "r", bucket: "bkt", accessKeyId: "k", secretAccessKey: "s" }, client);
  };
  const part = await store((r) => ({ Body: Readable.from([object.subarray(0, 28)]), ContentLength: 28, ContentRange: `${r!.replace("=", " ")}/5000` })).start("att-1", 28);
  expect([part.bytes.equals(object.subarray(0, 28)), part.size]).toEqual([true, 5000]);
  const whole = Readable.from([object.subarray(0, 20), object.subarray(20)]);
  const all = await store(() => ({ Body: whole, ContentLength: 5000 })).start("att-1", 28);
  expect([all.bytes.equals(object.subarray(0, 28)), all.size, whole.destroyed]).toEqual([true, 5000, true]);
  const none = await store(() => { throw Object.assign(new Error("no such range"), { name: "InvalidRange" }); }).start("att-1", 28);
  expect(none).toEqual({ bytes: Buffer.alloc(0), size: 0 });
  await expect(store(() => { throw Object.assign(new Error("gone"), { name: "NoSuchKey" }); }).start("att-1", 28)).rejects.toSatisfy(isMissingBlob);
});

it("the service's own store opens locked files and, until the words are locked too, writes new ones as they come", async () => {
  const own = createBlobStore(loadConfig({
    ...process.env, DATABASE_URL: "postgres://x@localhost/x", AUTH_SECRET: "x".repeat(40), PROVIDER_KEY_SECRET: "y".repeat(40), APP_ORIGIN: "http://localhost:5173", BLOB_DIR: dir,
  }));
  const bytes = randomBytes(100);
  await own.put("att-n", bytes);
  expect(lies("att-n").equals(bytes)).toBe(true);
  expect(await own.relock("att-n")).toBe(true);
  expect((await read(await own.get("att-n"))).equals(bytes)).toBe(true);
});
