import { crc32, createInflateRaw } from "node:zlib";

/**
 * Zip, for reading what people send (design 2026-12-09 §3, §4): this module runs inside the reading child (child.ts) — erasable
 * TypeScript only, no import beyond Node — and also builds the start-up check's known-good .docx (gate.ts).
 *
 * Reading counts before it allocates: the entry count from the end record before the directory is walked, the sizes every entry
 * declares before anything is inflated, and each entry's actual bytes as they are inflated, 64 KiB at a time, stopping at the first
 * byte past what it declared. Zip64, encryption, a method other than stored or deflate and a duplicate name are refused.
 */

const utf8 = new TextEncoder();

/** Entries a zip may have, counted from its end record. */
export const ZIP_MAX_ENTRIES = 10_000;
/** What all entries together may declare they inflate to. */
export const ZIP_MAX_INFLATED = 100 * 1024 * 1024;
/** Inflated bytes handed on at a time. */
export const ZIP_CHUNK = 64 * 1024;

/** Why a file is not read, in the child's words (launch.ts turns each into a plain fact for the model). */
export type ReadCode = "too_big" | "damaged" | "not_document" | "encoding";

/** A file refused for a reason of its own. `message` is for no one: it is never written anywhere. */
export class ReadError extends Error {
  readonly code: ReadCode;
  constructor(code: ReadCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ZipEntry {
  name: string;
  method: 0 | 8;
  compressedSize: number;
  /** What the directory says it inflates to. */
  size: number;
  /** Where its data starts in the file. */
  dataStart: number;
}

export interface Zip {
  bytes: Buffer;
  entries: Map<string, ZipEntry>;
}

const damaged = (why: string) => new ReadError("damaged", why);

/** The zip `bytes` holds: its directory, read within the bounds above. A directory that points outside the file is damaged. */
export function readZip(bytes: Buffer): Zip {
  try {
    return directory(bytes);
  } catch (err) {
    if (err instanceof ReadError) throw err;
    throw damaged("a broken directory");
  }
}

function directory(bytes: Buffer): Zip {
  // The end record: 22 bytes, then a comment of at most 65,535.
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
    if (bytes.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw damaged("no end record");
  if (end >= 20 && bytes.readUInt32LE(end - 20) === 0x07064b50) throw damaged("Zip64");
  const disk = bytes.readUInt16LE(end + 4);
  const directoryDisk = bytes.readUInt16LE(end + 6);
  const onDisk = bytes.readUInt16LE(end + 8);
  const total = bytes.readUInt16LE(end + 10);
  const directorySize = bytes.readUInt32LE(end + 12);
  const directoryAt = bytes.readUInt32LE(end + 16);
  if (total === 0xffff || directorySize === 0xffffffff || directoryAt === 0xffffffff) throw damaged("Zip64");
  if (total > ZIP_MAX_ENTRIES) throw new ReadError("too_big", "too many entries");
  if (disk !== 0 || directoryDisk !== 0 || onDisk !== total) throw damaged("a zip of several disks");
  if (directoryAt + directorySize > end) throw damaged("the directory is not where it says");

  const entries = new Map<string, ZipEntry>();
  let declared = 0;
  let at = directoryAt;
  for (let k = 0; k < total; k++) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) throw damaged("a broken directory");
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const compressedSize = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const localAt = bytes.readUInt32LE(at + 42);
    if (at + 46 + nameLength > end) throw damaged("a broken directory");
    const name = bytes.toString("utf8", at + 46, at + 46 + nameLength);
    if (flags & 0x0041) throw damaged("encrypted");
    if (method !== 0 && method !== 8) throw damaged("an unknown method");
    if (compressedSize === 0xffffffff || size === 0xffffffff || localAt === 0xffffffff) throw damaged("Zip64");
    if (entries.has(name)) throw damaged("a name twice");
    declared += size;
    if (declared > ZIP_MAX_INFLATED) throw new ReadError("too_big", "too much declared");
    if (localAt + 30 > directoryAt || bytes.readUInt32LE(localAt) !== 0x04034b50) throw damaged("a broken entry");
    const dataStart = localAt + 30 + bytes.readUInt16LE(localAt + 26) + bytes.readUInt16LE(localAt + 28);
    if (dataStart + compressedSize > directoryAt) throw damaged("an entry past the directory");
    entries.set(name, { name, method, compressedSize, size, dataStart });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return { bytes, entries };
}

/**
 * The bytes `entry` inflates to, at most `ZIP_CHUNK` at a time, none held after it is handed on. A byte past the size the directory
 * declared, or data that does not inflate, is damaged; nothing past the excess is produced. Leaving early stops the inflating.
 */
export async function* inflated(zip: Zip, entry: ZipEntry): AsyncGenerator<Buffer> {
  const data = zip.bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  if (entry.method === 0) {
    if (data.length > entry.size) throw damaged("a stored entry past its size");
    for (let k = 0; k < data.length; k += ZIP_CHUNK) yield data.subarray(k, k + ZIP_CHUNK);
    return;
  }
  const inflater = createInflateRaw({ chunkSize: ZIP_CHUNK });
  inflater.end(data);
  let total = 0;
  try {
    for await (const chunk of inflater as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > entry.size) throw damaged("inflates past its declared size");
      yield chunk;
    }
  } catch (err) {
    if (err instanceof ReadError) throw err;
    throw damaged("does not inflate");
  } finally {
    inflater.destroy();
  }
}

/**
 * A zip of `entries`, stored (not compressed), in their order: what the start-up check's known-good .docx is made of.
 * (What the service makes for people: making/zip.ts.)
 */
export function storedZip(entries: ReadonlyArray<{ name: string; data: Uint8Array }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = utf8.encode(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // the name is UTF-8
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.set(nameBytes, 30);
    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    central.set(nameBytes, 46);
    locals.push(local, Buffer.from(data));
    centrals.push(central);
    offset += local.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = directoryEnd(entries.length, directory.length, offset);
  return Buffer.concat([...locals, directory, end]);
}

/** End record for a single classic ZIP directory with no comment. */
export function directoryEnd(count: number, size: number, offset: number): Buffer {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return end;
}
