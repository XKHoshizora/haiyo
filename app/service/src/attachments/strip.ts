import { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import type { Queryable } from "../db.ts";
import { newBlobKey, type BlobStore } from "./blob.ts";
import { discardBlob, holdBlob, type BlobLog } from "./pending.ts";

/**
 * A picture sent in chat loses what its file says about where, when and with what it was taken (security review S3-2): the EXIF (GPS,
 * the phone's make and model, the time), XMP, IPTC, comments, a content-credentials manifest, and whatever follows the picture's end
 * (a phone's second image or motion-photo video). Every person who can read the message, and the model vendor of every Agent that looks
 * at it, gets the bytes as stored.
 *
 * WITHOUT DECODING A PIXEL: the file's structure is read and its metadata segments are left out; the picture's own data is copied byte
 * for byte, so its pixels, its format, its frames and its size in pixels are exactly what was sent, whatever its size (no pixel limit,
 * no quality setting, no colour change). Kept, because they change how it looks: the colour profile (JPEG `ICC_PROFILE`, PNG `iCCP`,
 * WebP `ICCP`, GIF `ICCRGBG1`) and the other colour and rendering chunks, a JPEG's JFIF and Adobe segments, an animation's loop count —
 * and the orientation: when the EXIF said the picture is turned (2..8), a minimal EXIF holding that one tag is written in its place, so
 * every viewer that turned it before turns it the same way now (a browser does, so does a phone).
 *
 * Read in two passes over the stored blob (`planStrip`, then `applyPlan`), each a stream, so a file of any size takes no more memory
 * than a segment's head. A structure this does not read — a cut-off file, something that only starts like one of the four formats — is
 * `Unreadable`: the file is kept as it was sent.
 */

/** A piece of the output: the input's bytes from `from` up to `to` (exclusive), or bytes written in their place. */
export type Piece = { from: number; to: number } | Buffer;

export interface StripPlan {
  pieces: Piece[];
  /** The output's size in bytes. */
  size: number;
}

/** The file's structure is not one `planStrip` reads (cut off, malformed): it is kept as it is. Carries nothing of the file. */
export class Unreadable extends Error {
  constructor() {
    super("unreadable picture structure");
    this.name = "Unreadable";
  }
}

/**
 * At most this much of an EXIF block is read for its orientation: what a JPEG's APP1 segment can hold (its length field is two bytes),
 * so every EXIF a camera writes. Past it (only PNG and WebP can carry more) the rest is skipped unread; IFD0, which holds the orientation,
 * is at its start.
 */
const EXIF_READ_MAX = 65_533;

/** Pulls exact byte counts from a stream of chunks; `pos` is the offset of the next unread byte. */
class Reader {
  private buf: Buffer = Buffer.alloc(0);
  private readonly chunks: AsyncIterator<Buffer>;
  pos = 0;
  constructor(chunks: AsyncIterator<Buffer>) {
    this.chunks = chunks;
  }

  /** The next `n` bytes, left unread; fewer only at the end. */
  async peek(n: number): Promise<Buffer> {
    await this.fill(n);
    return this.buf.subarray(0, n);
  }

  private async fill(n: number): Promise<boolean> {
    while (this.buf.length < n) {
      const next = await this.chunks.next();
      if (next.done) return false;
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    }
    return true;
  }

  private consume(n: number): void {
    this.buf = this.buf.subarray(n);
    this.pos += n;
  }

  async bytes(n: number): Promise<Buffer> {
    if (!(await this.fill(n))) throw new Unreadable();
    const out = Buffer.from(this.buf.subarray(0, n));
    this.consume(n);
    return out;
  }

  async byte(): Promise<number> {
    return (await this.bytes(1))[0]!;
  }

  async skip(n: number): Promise<void> {
    let left = n;
    while (left > 0) {
      if (this.buf.length === 0 && !(await this.fill(1))) throw new Unreadable();
      const k = Math.min(left, this.buf.length);
      this.consume(k);
      left -= k;
    }
  }

  /** At most `max` bytes (fewer only at the end), the rest of `n` skipped. */
  async head(n: number, max: number): Promise<Buffer> {
    const out = await this.bytes(Math.min(n, max));
    await this.skip(n - out.length);
    return out;
  }

  /**
   * Past a JPEG scan's entropy-coded data, up to the next marker, which is left unread: a 0xFF followed by a byte that is not 0x00 (a
   * stuffed 0xFF), a restart marker or another 0xFF (fill). Walked through the buffer as it is, a pause only for the next chunk: a scan
   * made of stuffed bytes costs no more than any other (security review H4).
   */
  async toMarker(): Promise<void> {
    for (;;) {
      if (this.buf.length === 0 && !(await this.fill(1))) throw new Unreadable();
      const b = this.buf;
      let i = 0;
      for (;;) {
        const at = b.indexOf(0xff, i);
        if (at === -1 || at + 1 === b.length) {
          // No 0xFF left, or one whose next byte is in the next chunk: read on from it.
          i = at === -1 ? b.length : at;
          break;
        }
        const next = b[at + 1]!;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) i = at + 2;
        else if (next === 0xff) i = at + 1;
        else {
          this.consume(at);
          return;
        }
      }
      this.consume(i);
      if (this.buf.length > 0 && !(await this.fill(2))) throw new Unreadable();
    }
  }

  /** A JPEG marker's code: the first byte that is not 0xFF (a fill byte), read. Fill is walked through the buffer as `toMarker` does. */
  async markerCode(): Promise<number> {
    for (;;) {
      if (this.buf.length === 0 && !(await this.fill(1))) throw new Unreadable();
      const b = this.buf;
      let i = 0;
      while (i < b.length && b[i] === 0xff) i++;
      if (i < b.length) {
        const code = b[i]!;
        this.consume(i + 1);
        return code;
      }
      this.consume(i);
    }
  }
}

/** The pieces of an output, written in order; neighbouring copies are joined. */
class Output {
  readonly pieces: Piece[] = [];
  /** Something of the input is left out (or written differently). */
  changed = false;

  copy(from: number, to: number): void {
    if (to <= from) return;
    const last = this.pieces.at(-1);
    if (last !== undefined && !Buffer.isBuffer(last) && last.to === from) last.to = to;
    else this.pieces.push({ from, to });
  }

  write(bytes: Buffer): void {
    this.pieces.push(bytes);
    this.changed = true;
  }

  /** Writes `bytes` where the input's offset `at` falls in the output: a copy across it is split there. */
  insert(at: number, bytes: Buffer): void {
    this.changed = true;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i]!;
      if (Buffer.isBuffer(p) || p.to <= at) continue;
      if (p.from >= at) this.pieces.splice(i, 0, bytes);
      else this.pieces.splice(i, 1, { from: p.from, to: at }, bytes, { from: at, to: p.to });
      return;
    }
    this.pieces.push(bytes);
  }

  plan(): StripPlan | null {
    if (!this.changed) return null;
    return { pieces: this.pieces, size: this.pieces.reduce((n, p) => n + (Buffer.isBuffer(p) ? p.length : p.to - p.from), 0) };
  }
}

// --- the orientation --------------------------------------------------------------------------

/** The orientation tag (0x0112) of a TIFF block's first IFD: 1..8, or null when it has none or cannot be read. */
export function orientationOf(block: Buffer): number | null {
  const tiff = block.subarray(0, 6).toString("latin1") === "Exif\0\0" ? block.subarray(6) : block;
  if (tiff.length < 8) return null;
  const order = tiff.subarray(0, 2).toString("latin1");
  if (order !== "II" && order !== "MM") return null;
  const le = order === "II";
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  if (u16(2) !== 42) return null;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return null;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > tiff.length) return null;
    if (u16(e) !== 0x0112) continue;
    if (u16(e + 2) !== 3 || u32(e + 4) !== 1) return null;
    const value = u16(e + 8);
    return value >= 1 && value <= 8 ? value : null;
  }
  return null;
}

/** A TIFF block holding the orientation alone: big-endian, one IFD of one entry. 26 bytes. */
function orientationTiff(orientation: number): Buffer {
  const b = Buffer.alloc(26);
  b.write("MM", 0, "latin1");
  b.writeUInt16BE(42, 2);
  b.writeUInt32BE(8, 4);
  b.writeUInt16BE(1, 8);
  b.writeUInt16BE(0x0112, 10);
  b.writeUInt16BE(3, 12);
  b.writeUInt32BE(1, 14);
  b.writeUInt16BE(orientation, 18);
  // (the value's other two bytes and the next IFD's offset stay 0)
  return b;
}

/** An orientation that turns or mirrors the picture: one worth writing back. */
const turns = (o: number | null): o is number => o !== null && o !== 1;

// --- JPEG -------------------------------------------------------------------------------------

const APP0 = 0xe0;
const APP1 = 0xe1;
const APP2 = 0xe2;
const APP14 = 0xee;
const COM = 0xfe;
const SOS = 0xda;
const EOI = 0xd9;

/** An APPn segment kept, by its marker and the identifier its payload starts with; every other APPn and every comment is left out. */
function keptApp(marker: number, id: Buffer): boolean {
  const starts = (s: string) => id.subarray(0, s.length).toString("latin1") === s;
  if (marker === APP0) return starts("JFIF\0") || starts("JFXX\0");
  if (marker === APP2) return starts("ICC_PROFILE\0");
  if (marker === APP14) return starts("Adobe");
  return false;
}

/**
 * At most this many markers (segments, and markers standing alone) outside a JPEG's scans are walked; past them the file is `Unreadable`,
 * kept as sent. Each costs a few reads however small it is, so a file made of empty segments would otherwise cost minutes (security
 * review H4). Why this many: a picture has tens to hundreds — its tables, a header per scan (a progressive one has about ten scans), an
 * ICC profile in at most 255 pieces (its sequence number is one byte), an extended XMP in one piece per 64 KB of it (4 GB of XMP to
 * reach this) — and 65 536 of them are still walked in a few tens of milliseconds.
 */
const JPEG_MARKERS_MAX = 65_536;

async function jpeg(r: Reader, total: number): Promise<StripPlan | null> {
  const out = new Output();
  await r.skip(2); // SOI
  out.copy(0, 2);
  let orientation: number | null = null;
  let exifSeen = false;
  // Where a written orientation goes: right after SOI, or after a JFIF segment that comes first (as a camera writes them).
  let at = 2;
  let first = true;
  for (let markers = 1; ; markers++) {
    if (markers > JPEG_MARKERS_MAX) throw new Unreadable();
    const start = r.pos;
    if ((await r.byte()) !== 0xff) throw new Unreadable();
    const marker = await r.markerCode();
    if (marker === EOI) {
      out.copy(start, r.pos);
      break;
    }
    if (marker === 0xd8 || marker === 0x00) throw new Unreadable();
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      out.copy(start, r.pos);
      continue;
    }
    const length = (await r.bytes(2)).readUInt16BE(0);
    if (length < 2) throw new Unreadable();
    const payload = length - 2;
    if ((marker >= APP0 && marker <= 0xef) || marker === COM) {
      if (marker === APP1) {
        const block = await r.head(payload, EXIF_READ_MAX);
        if (!exifSeen && block.subarray(0, 6).toString("latin1") === "Exif\0\0") {
          exifSeen = true;
          orientation = orientationOf(block);
        }
        out.changed = true;
      } else {
        const id = await r.head(payload, 12);
        if (marker !== COM && keptApp(marker, id)) {
          out.copy(start, r.pos);
          if (first && marker === APP0) at = r.pos;
        } else {
          out.changed = true;
        }
      }
    } else {
      await r.skip(payload);
      if (marker === SOS) await r.toMarker();
      out.copy(start, r.pos);
    }
    first = false;
  }
  // Anything after the picture's end (a second image, a motion photo's video, a trailer) is not the picture.
  if (r.pos < total) out.changed = true;
  if (turns(orientation)) {
    const tiff = orientationTiff(orientation);
    const head = Buffer.alloc(4);
    head.writeUInt16BE(0xff00 | APP1, 0);
    head.writeUInt16BE(2 + 6 + tiff.length, 2);
    out.insert(at, Buffer.concat([head, Buffer.from("Exif\0\0", "latin1"), tiff]));
  }
  return out.plan();
}

// --- PNG --------------------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

/** The ancillary chunks kept: colour, transparency, rendering and animation; every other ancillary chunk (text, time, EXIF, private ones) goes. */
const PNG_KEPT = new Set(["tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "mDCV", "mDCv", "cLLI", "cLLi", "bKGD", "hIST", "pHYs", "sPLT", "acTL", "fcTL", "fdAT"]);

async function png(r: Reader, total: number): Promise<StripPlan | null> {
  const out = new Output();
  await r.skip(8);
  out.copy(0, 8);
  let orientation: number | null = null;
  let at = -1;
  for (;;) {
    const start = r.pos;
    const head = await r.bytes(8);
    const length = head.readUInt32BE(0);
    const type = head.subarray(4, 8).toString("latin1");
    if (length > 0x7fffffff || !/^[A-Za-z]{4}$/.test(type) || (start === 8) !== (type === "IHDR")) throw new Unreadable();
    if (type === "eXIf") {
      const found = orientationOf(await r.head(length, EXIF_READ_MAX));
      orientation ??= found;
      await r.skip(4);
      out.changed = true;
    } else {
      await r.skip(length + 4);
      // A critical chunk (an upper-case first letter) is always kept: the picture cannot be read without it.
      if ((type.charCodeAt(0) & 0x20) === 0 || PNG_KEPT.has(type)) out.copy(start, r.pos);
      else out.changed = true;
    }
    if (type === "IHDR") at = r.pos;
    if (type === "IEND") break;
  }
  if (r.pos < total) out.changed = true;
  if (turns(orientation)) {
    const tiff = orientationTiff(orientation);
    const chunk = Buffer.alloc(12 + tiff.length);
    chunk.writeUInt32BE(tiff.length, 0);
    chunk.write("eXIf", 4, "latin1");
    tiff.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + tiff.length)), 8 + tiff.length);
    // Right after IHDR: before the picture's data, where a reader looks for it.
    out.insert(at, chunk);
  }
  return out.plan();
}

// --- WebP -------------------------------------------------------------------------------------

/** The chunks of a WebP kept: the picture, its alpha, its animation and its colour profile. EXIF, XMP and unknown chunks go. */
const WEBP_KEPT = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]);
const VP8X_EXIF = 0x08;
const VP8X_XMP = 0x04;

async function webp(r: Reader, total: number): Promise<StripPlan | null> {
  const out = new Output();
  const riff = await r.bytes(12);
  const end = 8 + riff.readUInt32LE(4);
  if (end > total || end < 12) throw new Unreadable();
  let orientation: number | null = null;
  /** The offset of VP8X's flags byte, when there is one. */
  let flagsAt = -1;
  let flags = 0;
  let kept = 4; // "WEBP"
  const copies: Array<{ from: number; to: number }> = [];
  while (r.pos < end) {
    const start = r.pos;
    const head = await r.bytes(8);
    const type = head.subarray(0, 4).toString("latin1");
    const size = head.readUInt32LE(4);
    const padded = size + (size & 1);
    if (start + 8 + padded > end) throw new Unreadable();
    if (type === "EXIF") {
      const found = orientationOf(await r.head(size, EXIF_READ_MAX));
      orientation ??= found;
      await r.skip(padded - size);
      out.changed = true;
      continue;
    }
    if (type === "VP8X" && flagsAt === -1 && size >= 10) {
      flagsAt = r.pos;
      flags = await r.byte();
      await r.skip(padded - 1);
    } else {
      await r.skip(padded);
    }
    if (WEBP_KEPT.has(type)) {
      copies.push({ from: start, to: r.pos });
      kept += 8 + padded;
    } else {
      out.changed = true;
    }
  }
  if (end < total) out.changed = true;
  const exif = turns(orientation) && flagsAt !== -1 ? orientationTiff(orientation) : null;
  const newFlags = (flags & ~(VP8X_EXIF | VP8X_XMP)) | (exif !== null ? VP8X_EXIF : 0);
  if (flagsAt !== -1 && newFlags !== flags) out.changed = true;
  if (!out.changed) return null;
  const size = kept + (exif !== null ? 8 + exif.length : 0);
  const header = Buffer.from(riff);
  header.writeUInt32LE(size, 4);
  out.write(header);
  for (const c of copies) {
    if (flagsAt >= c.from && flagsAt < c.to) {
      out.copy(c.from, flagsAt);
      out.write(Buffer.from([newFlags]));
      out.copy(flagsAt + 1, c.to);
    } else {
      out.copy(c.from, c.to);
    }
  }
  if (exif !== null) {
    const head = Buffer.alloc(8);
    head.write("EXIF", 0, "latin1");
    head.writeUInt32LE(exif.length, 4);
    out.write(Buffer.concat([head, exif]));
  }
  return out.plan();
}

// --- GIF --------------------------------------------------------------------------------------

/** The application extensions kept: an animation's loop count, and the colour profile. */
const GIF_APPS_KEPT = ["NETSCAPE2.0", "ANIMEXTS1.0", "ICCRGBG1012"];

async function subBlocks(r: Reader): Promise<void> {
  for (;;) {
    const n = await r.byte();
    if (n === 0) return;
    await r.skip(n);
  }
}

const colourTable = (packed: number): number => ((packed & 0x80) !== 0 ? 3 * 2 ** ((packed & 0x07) + 1) : 0);

async function gif(r: Reader, total: number): Promise<StripPlan | null> {
  const out = new Output();
  const head = await r.bytes(13);
  await r.skip(colourTable(head[10]!));
  out.copy(0, r.pos);
  for (;;) {
    const start = r.pos;
    const block = await r.byte();
    if (block === 0x3b) {
      out.copy(start, r.pos);
      break;
    }
    if (block === 0x2c) {
      const descriptor = await r.bytes(9);
      await r.skip(colourTable(descriptor[8]!));
      await r.skip(1); // LZW minimum code size
      await subBlocks(r);
      out.copy(start, r.pos);
      continue;
    }
    if (block !== 0x21) throw new Unreadable();
    const label = await r.byte();
    let keep = label === 0xf9 || label === 0x01; // graphic control, plain text: part of the picture
    if (label === 0xff) {
      const n = await r.byte();
      const id = await r.bytes(n);
      keep = n === 11 && GIF_APPS_KEPT.includes(id.toString("latin1"));
    }
    await subBlocks(r);
    if (keep) out.copy(start, r.pos);
    else out.changed = true;
  }
  if (r.pos < total) out.changed = true;
  return out.plan();
}

// --- the two passes ---------------------------------------------------------------------------

/**
 * Pass one: what to write in place of `source` (a stream of the whole file, `total` bytes), or null when it holds nothing to leave out.
 * Reads only as far as the picture's end. Throws `Unreadable` for a structure it does not read (also for a file that is none of the four).
 */
export async function planStrip(source: AsyncIterable<Buffer>, total: number): Promise<StripPlan | null> {
  const chunks = source[Symbol.asyncIterator]();
  const r = new Reader(chunks);
  try {
    const magic = await r.peek(12);
    if (magic.length < 12) throw new Unreadable();
    if (magic[0] === 0xff && magic[1] === 0xd8 && magic[2] === 0xff) return await jpeg(r, total);
    if (magic.subarray(0, 8).equals(PNG_SIGNATURE)) return await png(r, total);
    if (magic.subarray(0, 4).toString("latin1") === "RIFF" && magic.subarray(8, 12).toString("latin1") === "WEBP") return await webp(r, total);
    if (/^GIF8[79]a$/.test(magic.subarray(0, 6).toString("latin1"))) return await gif(r, total);
    throw new Unreadable();
  } finally {
    // Read only as far as needed: the rest of the stream is let go (a file stream closed, an S3 body released).
    await chunks.return?.();
  }
}

/** Pass two: `plan`'s output, read from `source` (the same file again). The input is not read past the last byte the plan copies. */
export async function* applyPlan(source: AsyncIterable<Buffer>, plan: StripPlan): AsyncGenerator<Buffer> {
  const { pieces } = plan;
  let i = 0;
  let offset = 0;
  for await (const raw of source) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const end = offset + chunk.length;
    while (i < pieces.length) {
      const p = pieces[i]!;
      if (Buffer.isBuffer(p)) {
        yield p;
        i++;
        continue;
      }
      if (p.from >= end) break;
      const a = Math.max(p.from, offset);
      const b = Math.min(p.to, end);
      if (b > a) yield chunk.subarray(a - offset, b - offset);
      if (p.to > end) break;
      i++;
    }
    offset = end;
    if (i >= pieces.length) break;
  }
  for (; i < pieces.length; i++) {
    const p = pieces[i]!;
    if (!Buffer.isBuffer(p)) throw new Error("the stored file is shorter than when it was read");
    yield p;
  }
}

/**
 * The picture stored under `key` (`size` bytes), without its metadata: the same blob when it holds none, or when its structure is not one
 * `planStrip` reads (then logged, with nothing of the file); else a new blob, held (pending.ts) and written from the two passes, and
 * `key` discarded. On a failure writing it the new blob is discarded and the error thrown (the caller discards `key`).
 */
export async function withoutMetadata(
  deps: { db: Queryable; blobs: BlobStore },
  key: string,
  size: number,
  log: BlobLog & { info(details: { key: string }, msg: string): void },
): Promise<{ key: string; size: number }> {
  let plan: StripPlan | null;
  try {
    plan = await planStrip(await deps.blobs.get(key), size);
  } catch (err) {
    if (!(err instanceof Unreadable)) throw err;
    log.info({ key }, "a picture's structure could not be read: stored as it was sent, its metadata with it");
    return { key, size };
  }
  if (plan === null) return { key, size };
  const next = newBlobKey("att");
  await holdBlob(deps.db, next);
  try {
    const written = await deps.blobs.put(next, Readable.from(applyPlan(await deps.blobs.get(key), plan)));
    if (written.size !== plan.size) throw new Error("a picture without its metadata was not written whole");
  } catch (err) {
    await discardBlob(deps, next, log);
    throw err;
  }
  await discardBlob(deps, key, log);
  return { key: next, size: plan.size };
}
