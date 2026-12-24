import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { pipeline, Readable, Transform } from "node:stream";
import { isMissingBlob, type BlobStore, type ByteRange, type RawBlobStore } from "../attachments/blob.ts";
import { countUnopened, textKeys } from "./lock.ts";

/**
 * Files are locked where they lie (docs/design/2026-12-23-sealed-at-rest.md): a wrapper round the blob store, so nothing else knows.
 *
 * A locked file is a header — a sign, the number of the key, a random salt — and pieces of 64 KiB, each with a tag of its own. A file has
 * a key of its own, made from the site's key, the salt and the name it is stored under, so bytes copied under another name do not open.
 * A piece is bound to its number and to whether it is the last, so pieces cannot be moved, repeated or cut off; and a range of the file is
 * one exact range of what is stored. A file that does not begin with the sign is one from before: it is read as it is.
 */
const SIGN = Buffer.from("\u0089haiyo\u0000\u0001", "latin1");
const SALT_BYTES = 16;
const HEADER_BYTES = SIGN.length + 4 + SALT_BYTES;
const PIECE = 64 * 1024;
const TAG_BYTES = 16;
const LOCKED_PIECE = PIECE + TAG_BYTES;

/** What a file that does not open fails with, in its `code`: a wrong key, or bytes that are not what was written. */
export const FILE_UNOPENED = "file_unopened";
function unopened(key: number): Error {
  countUnopened(key);
  return Object.assign(new Error("a stored file did not open"), { code: FILE_UNOPENED });
}

interface Header {
  key: number;
  salt: Buffer;
}

function headerOf(bytes: Buffer): Header | null {
  if (bytes.length < HEADER_BYTES || !bytes.subarray(0, SIGN.length).equals(SIGN)) return null;
  return { key: bytes.readUInt32BE(SIGN.length), salt: Buffer.from(bytes.subarray(SIGN.length + 4, HEADER_BYTES)) };
}

function fileKey(name: string, h: Header): Buffer {
  const secret = textKeys().byNumber.get(h.key)?.files;
  if (!secret) throw unopened(h.key);
  return Buffer.from(hkdfSync("sha256", secret, h.salt, `haiyo/file/v1\u0000${name}`, 32));
}

function nonce(piece: number, last: boolean): Buffer {
  const n = Buffer.alloc(12);
  n.writeUInt32BE(piece, 7);
  n[11] = last ? 1 : 0;
  return n;
}

/** `source` through `through`, each ended by the other's end or failure. */
function via(source: Readable, through: Transform): Transform {
  // (Whoever reads `through` hears of a failure there: the callback is only what keeps it from being nobody's.)
  pipeline(source, through, () => {});
  return through;
}

/** Bytes gathered until a piece is whole. */
function gatherer(size: number, piece: (bytes: Buffer) => void) {
  let held: Buffer[] = [];
  let length = 0;
  return {
    add(chunk: Buffer): void {
      held.push(chunk);
      length += chunk.length;
      // (A whole piece waits for the byte behind it: only then is it known not to be the last.)
      if (length <= size) return;
      let all = Buffer.concat(held, length);
      while (all.length > size) {
        piece(all.subarray(0, size));
        all = all.subarray(size);
      }
      held = [all];
      length = all.length;
    },
    rest: (): Buffer => Buffer.concat(held, length),
  };
}

function lockPiece(key: Buffer, n: number, last: boolean, bytes: Buffer): Buffer[] {
  const cipher = createCipheriv("aes-256-gcm", key, nonce(n, last), { authTagLength: TAG_BYTES });
  const body = cipher.update(bytes);
  cipher.final();
  return [body, cipher.getAuthTag()];
}

/** The locked file of what goes through it. `whole`: asked before the last piece is written; a rejection leaves the file unfinished. */
function locking(name: string, count: (bytes: number) => void, whole?: () => Promise<void>): Transform {
  const header: Header = { key: textKeys().locking, salt: randomBytes(SALT_BYTES) };
  const key = fileKey(name, header);
  const number = Buffer.alloc(4);
  number.writeUInt32BE(header.key);
  let n = 0;
  const out = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      count(chunk.length);
      gathered.add(chunk);
      done();
    },
    flush(done) {
      const finish = (): void => {
        for (const b of lockPiece(key, n, true, gathered.rest())) out.push(b);
        done();
      };
      if (whole) whole().then(finish, done);
      else finish();
    },
  });
  const gathered = gatherer(PIECE, (bytes) => {
    for (const b of lockPiece(key, n, false, bytes)) out.push(b);
    n += 1;
  });
  out.push(Buffer.concat([SIGN, number, header.salt]));
  return out;
}

function opener(name: string, h: Header) {
  const key = fileKey(name, h);
  return (n: number, last: boolean, bytes: Buffer): Buffer => {
    if (bytes.length < TAG_BYTES) throw unopened(h.key);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce(n, last), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
    const words = decipher.update(bytes.subarray(0, bytes.length - TAG_BYTES));
    try {
      decipher.final();
    } catch {
      throw unopened(h.key);
    }
    return words;
  };
}

/** A whole stored file, opened when it is a locked one: which it is, its own first bytes say. */
function openingWhole(name: string): Transform {
  let start: Buffer | null = Buffer.alloc(0);
  let open: ReturnType<typeof opener> | null = null;
  let n = 0;
  const out = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      try {
        if (start === null) {
          if (open) gathered.add(chunk);
          else out.push(chunk);
        } else {
          start = Buffer.concat([start, chunk]);
          if (start.length >= HEADER_BYTES) begin(start);
        }
        done();
      } catch (err) {
        done(err as Error);
      }
    },
    flush(done) {
      try {
        if (start !== null) begin(start);
        if (open) out.push(open(n, true, gathered.rest()));
        done();
      } catch (err) {
        done(err as Error);
      }
    },
  });
  const gathered = gatherer(LOCKED_PIECE, (bytes) => {
    out.push(open!(n, false, bytes));
    n += 1;
  });
  function begin(bytes: Buffer): void {
    start = null;
    const header = headerOf(bytes);
    if (header) {
      open = opener(name, header);
      gathered.add(bytes.subarray(HEADER_BYTES));
    } else if (bytes.length > 0) out.push(bytes);
  }
  return out;
}

/** The bytes `range` of a locked file: the range of what is stored that holds them, and what opens it. */
function openingRange(name: string, h: Header, stored: number, range: ByteRange): { stored: ByteRange; through: Transform } {
  const locked = stored - HEADER_BYTES;
  const pieces = Math.ceil(locked / LOCKED_PIECE);
  const size = locked - pieces * TAG_BYTES;
  if (range.start < 0 || range.end < range.start || range.end >= size) throw new Error("the range asked for is not within the stored file");
  const first = Math.floor(range.start / PIECE);
  const last = Math.floor(range.end / PIECE);
  const open = opener(name, h);
  let n = first;
  const piece = (bytes: Buffer): void => {
    const words = open(n, n === pieces - 1, bytes);
    out.push(words.subarray(Math.max(0, range.start - n * PIECE), Math.min(words.length, range.end - n * PIECE + 1)));
    n += 1;
  };
  const gathered = gatherer(LOCKED_PIECE, piece);
  const out = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      try {
        gathered.add(chunk);
        done();
      } catch (err) {
        done(err as Error);
      }
    },
    flush(done) {
      try {
        piece(gathered.rest());
        // (The store ended before the range did.)
        done(n === last + 1 ? null : unopened(h.key));
      } catch (err) {
        done(err as Error);
      }
    },
  });
  // Never past the end: S3 answers a range that is with a shorter one, which the store refuses.
  return { stored: { start: HEADER_BYTES + first * LOCKED_PIECE, end: Math.min(stored, HEADER_BYTES + (last + 1) * LOCKED_PIECE) - 1 }, through: out };
}

export interface WordsFiles extends BlobStore {
  /** Whether the stored file `key` is still to be locked with the key that locks now; null when there is no such file. */
  unlocked(key: string): Promise<boolean | null>;
  /** Locks the stored file `key` with the key that locks now, unless it is; whether it did, and null when there is no such file. */
  relock(key: string): Promise<boolean | null>;
}

/** Whether `store` locks its files. (The service's own does; one a test gives the app may not.) */
export const locksFiles = (store: BlobStore): store is WordsFiles => "relock" in store;

/** How often a ranged read begins again because another file took the place of the one it had begun with. (The job does that once.) */
const TRIES = 3;

/**
 * `store` with its files locked. `lock`: whether new ones are (`TEXT_SEAL`); locked ones are opened either way. `readable`: names that are
 * never locked.
 */
export function lockedFiles(store: RawBlobStore, o: { lock: boolean; readable: readonly string[] }): WordsFiles {
  return {
    async put(key, body, call) {
      if (!o.lock || o.readable.includes(key)) return store.put(key, body, call);
      let size = 0;
      const source = Buffer.isBuffer(body) ? Readable.from([body]) : body;
      await store.put(key, via(source, locking(key, (n) => void (size += n))), call);
      return { size };
    },
    async get(key, range) {
      if (!range) return via(await store.get(key), openingWhole(key));
      // How the file lies, then the bytes of that very file: the job may put a locked one in its place between the two.
      for (let i = 0; i < TRIES; i++) {
        const start = await store.start(key, HEADER_BYTES);
        const header = headerOf(start.bytes);
        const opening = header && openingRange(key, header, start.size, range);
        const bytes = await store.part(key, opening ? opening.stored : range, start.version);
        if (bytes) return opening ? via(bytes, opening.through) : bytes;
      }
      throw new Error("a stored file was replaced each time it was read");
    },
    delete: (key, call) => store.delete(key, call),
    async unlocked(key) {
      if (o.readable.includes(key)) return false;
      try {
        return headerOf((await store.start(key, HEADER_BYTES)).bytes)?.key !== textKeys().locking;
      } catch (err) {
        if (isMissingBlob(err)) return null;
        throw err;
      }
    },
    async relock(key) {
      if (o.readable.includes(key)) return false;
      let start: { bytes: Buffer; size: number };
      let raw: Readable;
      try {
        start = await store.start(key, HEADER_BYTES);
        if (headerOf(start.bytes)?.key === textKeys().locking) return false;
        raw = await store.get(key);
      } catch (err) {
        if (isMissingBlob(err)) return null;
        throw err;
      }
      // The new file takes the old one's place as it is finished, and Windows gives the place only once the old one is closed. This is
      // somebody's only copy: before it is replaced, as many bytes have gone in as the old one had.
      const closed = once(raw, "close");
      closed.catch(() => {}); // (a file that cannot be read to its end fails the write itself)
      const old = headerOf(start.bytes);
      const pieces = Math.ceil((start.size - HEADER_BYTES) / LOCKED_PIECE);
      const expected = old ? start.size - HEADER_BYTES - pieces * TAG_BYTES : start.size;
      let size = 0;
      const through = locking(key, (n) => void (size += n), async () => {
        await closed;
        if (size !== expected) throw new Error("a stored file was not read to its end; it stays as it is");
      });
      await store.put(key, via(via(raw, openingWhole(key)), through));
      return true;
    },
  };
}
