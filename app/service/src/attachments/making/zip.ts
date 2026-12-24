import { promisify } from "node:util";
import { constants, crc32, deflateRaw, deflateRawSync } from "node:zlib";
import { directoryEnd } from "../reading/zip.ts";

/**
 * Zip, for writing what the service makes: whole in memory (`zipOf`: a workbook, whose parts are there already) or while it is sent
 * (`zipStream`: a person's own data, src/mydata/, whose size nobody knows before it ends). Runs in the making worker too: erasable
 * TypeScript only, no import beyond Node and reading/zip.ts.
 */

/** 1980-01-01 00:00 in a zip's DOS date and time: a valid date (some readers refuse 0). */
const DOS_EPOCH: DosTime = { date: (0 << 9) | (1 << 5) | 1, time: 0 };

export interface DosTime {
  date: number;
  time: number;
}

/** A wall clock's moment as a zip says it: from 1980, to two seconds. A zip knows no time zone. */
export const dosTime = (w: { y: number; m: number; d: number; h: number; mi: number }): DosTime =>
  w.y < 1980 || w.y > 2107 ? DOS_EPOCH : { date: ((w.y - 1980) << 9) | (w.m << 5) | w.d, time: (w.h << 11) | (w.mi << 5) };

interface Entry {
  name: Buffer;
  at: DosTime;
  crc: number;
  packed: number;
  size: number;
  /** The general purpose bits: 11, the name is UTF-8; 3, the sizes stand after the data. */
  flags: number;
}

const UTF8 = 0x0800;
const SIZES_AFTER = 0x0008;

function localHeader(e: Entry): Buffer {
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(e.flags, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(e.at.time, 10);
  local.writeUInt16LE(e.at.date, 12);
  local.writeUInt32LE(e.crc, 14);
  local.writeUInt32LE(e.packed, 18);
  local.writeUInt32LE(e.size, 22);
  local.writeUInt16LE(e.name.length, 26);
  local.writeUInt16LE(0, 28);
  return Buffer.concat([local, e.name]);
}

function directoryEntry(e: Entry, offset: number): Buffer {
  const dir = Buffer.alloc(46);
  dir.writeUInt32LE(0x02014b50, 0);
  dir.writeUInt16LE(20, 4);
  dir.writeUInt16LE(20, 6);
  dir.writeUInt16LE(e.flags, 8);
  dir.writeUInt16LE(8, 10);
  dir.writeUInt16LE(e.at.time, 12);
  dir.writeUInt16LE(e.at.date, 14);
  dir.writeUInt32LE(e.crc, 16);
  dir.writeUInt32LE(e.packed, 20);
  dir.writeUInt32LE(e.size, 24);
  dir.writeUInt16LE(e.name.length, 28);
  dir.writeUInt32LE(offset, 42);
  return Buffer.concat([dir, e.name]);
}

/** A zip of `entries`, each deflated, in their order: local headers, the directory, its end. No Zip64: a workbook is far smaller. */
export function zipOf(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  const out: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const packed = deflateRawSync(data, { level: 6 });
    const entry: Entry = { name: Buffer.from(name, "utf8"), at: DOS_EPOCH, crc: crc32(data), packed: packed.length, size: data.length, flags: UTF8 };
    const local = localHeader(entry);
    out.push(local, packed);
    central.push(directoryEntry(entry, offset));
    offset += local.length + packed.length;
  }
  const directory = Buffer.concat(central);
  return Buffer.concat([...out, directory, directoryEnd(entries.length, directory.length, offset)]);
}

/** Text is gathered to this much before it is packed: less, and each piece would start with nothing to refer back to. */
const PIECE = 64 * 1024;
/** What a zip without Zip64 can say: sizes and places in 32 bits, the number of files in 16. */
const MOST_BYTES = 0xffffffff;
const MOST_FILES = 0xffff;

const pack = promisify<Buffer, { level: number; finishFlush: number }, Buffer>(deflateRaw);
/** An empty last block: ends a deflate stream whose blocks before it were all "not the last". */
const LAST_BLOCK = Buffer.from([0x03, 0x00]);

/** `text` gathered into pieces of `PIECE` bytes and more. */
async function* pieces(text: AsyncIterable<string>): AsyncGenerator<Buffer> {
  let held: Buffer[] = [];
  let bytes = 0;
  for await (const part of text) {
    const b = Buffer.from(part, "utf8");
    held.push(b);
    bytes += b.length;
    if (bytes < PIECE) continue;
    const piece = Buffer.concat(held);
    held = [];
    bytes = 0;
    yield piece;
  }
  if (bytes > 0) yield Buffer.concat(held);
}

/**
 * A zip made while it is read: each file's text is asked for only when what came before it has been taken, so what is in memory is one
 * piece and the directory. The packing runs beside the thread that serves everyone (zlib's own). The sizes stand after each file's data,
 * which every unzipper reads; `at` is every file's date. It ends with an error, and no directory, past what a zip without Zip64 can say.
 */
export async function* zipStream(files: AsyncIterable<{ name: string; text: AsyncIterable<string> }>, at: DosTime): AsyncGenerator<Buffer> {
  const central: Buffer[] = [];
  let offset = 0;
  const within = (bytes: number): number => {
    if (bytes > MOST_BYTES) throw new Error("a zip past 4 GB");
    return bytes;
  };
  for await (const { name, text } of files) {
    if (central.length + 1 >= MOST_FILES) throw new Error("a zip of too many files");
    const entry: Entry = { name: Buffer.from(name, "utf8"), at, crc: 0, packed: 0, size: 0, flags: UTF8 | SIZES_AFTER };
    const local = localHeader(entry);
    yield local;
    for await (const piece of pieces(text)) {
      // Each piece is packed by itself up to a byte's end, so the pieces one after another are one deflate stream.
      const packed = await pack(piece, { level: 6, finishFlush: constants.Z_SYNC_FLUSH });
      entry.crc = crc32(piece, entry.crc);
      entry.size = within(entry.size + piece.length);
      entry.packed += packed.length;
      within(offset + entry.packed);
      yield packed;
    }
    entry.packed += LAST_BLOCK.length;
    const after = Buffer.alloc(16);
    after.writeUInt32LE(0x08074b50, 0);
    after.writeUInt32LE(entry.crc, 4);
    after.writeUInt32LE(entry.packed, 8);
    after.writeUInt32LE(entry.size, 12);
    yield Buffer.concat([LAST_BLOCK, after]);
    central.push(directoryEntry(entry, offset));
    offset = within(offset + local.length + entry.packed + after.length);
  }
  const directory = Buffer.concat(central);
  within(offset + directory.length);
  yield Buffer.concat([directory, directoryEnd(central.length, directory.length, offset)]);
}
