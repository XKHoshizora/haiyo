import { readdirSync } from "node:fs";
import { Readable } from "node:stream";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { applyPlan, orientationOf, planStrip, Unreadable } from "../src/attachments/strip.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * Security review S3-2: a picture sent in chat is stored without what its file says about where, when and with what it was taken —
 * by leaving its metadata segments out, never by decoding it (attachments/strip.ts). Its pixels, format, frames, colour profile and
 * orientation are what was sent; its EXIF (GPS, make, model, time), XMP, IPTC, comments and anything after its end are not. A file
 * that is not a picture the service shows (`inline`) is the person's document, kept byte for byte.
 */

const { dir: blobDir, blobs } = useProbeBlobs("af-strip-");
const { app, db } = useApp({ blobs });

/** What a phone writes: its make and model, the time, where it was (GPS), and an XMP packet naming the city. All synthetic. */
const EXIF = {
  IFD0: { Make: "SyntheticMaker", Model: "SyntheticPhone 9", DateTime: "2026:11:01 10:00:00", ImageDescription: "synthetic-description" },
  IFD3: { GPSLatitudeRef: "N", GPSLatitude: "35/1 41/1 2253/100", GPSLongitudeRef: "E", GPSLongitude: "139/1 41/1 3024/100" },
};
const XMP =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" photoshop:City="SyntheticCity"/></rdf:RDF></x:xmpmeta>';
/** Words of the metadata above: none may be left in a stripped file. */
const WORDS = ["SyntheticMaker", "SyntheticPhone", "synthetic-description", "SyntheticCity", "2026:11:01"];

/** A small picture with some detail (a gradient and a pattern), so its pixels say something. */
async function picture(width = 64, height = 48): Promise<ReturnType<typeof sharp>> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 4) & 255;
      raw[i + 1] = (y * 5) & 255;
      raw[i + 2] = ((x ^ y) * 7) & 255;
    }
  return sharp(raw, { raw: { width, height, channels: 3 } });
}
/** The same with a phone's metadata: turned (orientation `o`), EXIF with GPS, XMP, an sRGB colour profile. */
const withPhoneMetadata = async (o: number) => (await picture()).withMetadata({ orientation: o }).withExifMerge(EXIF).withXmp(XMP);

/** `n`-byte chunks, as a stream gives them: every parse must hold across chunk boundaries. */
const chunked = (b: Buffer, n: number): Readable => Readable.from(Array.from({ length: Math.ceil(b.length / n) }, (_, i) => b.subarray(i * n, (i + 1) * n)));

async function collect(parts: AsyncIterable<Buffer>): Promise<Buffer> {
  const all: Buffer[] = [];
  for await (const p of parts) all.push(p);
  return Buffer.concat(all);
}

async function strip(input: Buffer, chunk = input.length): Promise<Buffer> {
  const plan = await planStrip(chunked(input, chunk), input.length);
  if (plan === null) return input;
  const out = await collect(applyPlan(chunked(input, chunk), plan));
  expect(out.length).toBe(plan.size);
  return out;
}

/** The pixels as decoded, every frame, not turned. */
const pixels = async (b: Buffer) => sharp(b, { pages: -1 }).raw().toBuffer();

async function expectClean(input: Buffer, output: Buffer) {
  const before = await sharp(input).metadata();
  const after = await sharp(output).metadata();
  for (const w of WORDS) expect([w, output.includes(w)]).toEqual([w, false]);
  expect(after.xmp).toBeUndefined();
  expect(after.iptc).toBeUndefined();
  expect(after.comments).toBeUndefined();
  // (No orientation is orientation 1: upright.)
  expect([after.format, after.width, after.height, after.pages, after.orientation ?? 1]).toEqual([before.format, before.width, before.height, before.pages, before.orientation ?? 1]);
  expect(before.icc).toBeDefined();
  expect(after.icc?.equals(before.icc!)).toBe(true);
  // The EXIF left is the orientation alone (a minimal block), or none.
  if ((before.orientation ?? 1) !== 1) expect([orientationOf(after.exif!), after.exif!.length <= 32]).toEqual([before.orientation, true]);
  else expect(after.exif).toBeUndefined();
  expect((await pixels(output)).equals(await pixels(input))).toBe(true);
  expect(output.length).toBeLessThan(input.length);
}

describe("a picture loses its metadata, and nothing else", () => {
  for (const [format, o] of [
    ["jpeg", 6],
    ["png", 8],
    ["webp", 3],
  ] as const) {
    it(`${format}: GPS, make, model, time, XMP go; pixels, colour profile and orientation (${o}) stay — also read in 7-byte chunks`, async () => {
      const input = await (await withPhoneMetadata(o))[format](format === "webp" ? { lossless: true } : {}).toBuffer();
      expect(WORDS.some((w) => input.includes(w))).toBe(true);
      const out = await strip(input);
      await expectClean(input, out);
      expect((await strip(input, 7)).equals(out)).toBe(true);
    });
  }

  it("a picture that is not turned keeps no EXIF at all, and a clean one is stored as it is (no plan)", async () => {
    const input = await (await withPhoneMetadata(1)).jpeg().toBuffer();
    await expectClean(input, await strip(input));
    for (const clean of [await (await picture()).png().toBuffer(), await (await picture()).jpeg().toBuffer(), await (await picture()).webp().toBuffer()]) {
      expect(await planStrip(Readable.from([clean]), clean.length)).toBeNull();
    }
  });

  it("jpeg: comments, IPTC, other APPn and whatever follows its end (a second image, a video) go; JFIF, ICC and Adobe stay", async () => {
    const clean = await (await picture()).jpeg({ quality: 90 }).toBuffer();
    const segment = (marker: number, body: Buffer) => {
      const head = Buffer.alloc(4);
      head.writeUInt16BE(0xff00 | marker, 0);
      head.writeUInt16BE(body.length + 2, 2);
      return Buffer.concat([head, body]);
    };
    const comment = segment(0xfe, Buffer.from("SyntheticMaker comment"));
    const iptc = segment(0xed, Buffer.from("Photoshop 3.0\0SyntheticCity"));
    const mpf = segment(0xe2, Buffer.from("MPF\0SyntheticPhone"));
    const adobe = segment(0xee, Buffer.from("Adobe\0\x64\0\0\0\0\x01"));
    // A JFIF APP0 first (version 1.01, no density unit, 1:1, no thumbnail), as most encoders write it.
    const jfif = segment(0xe0, Buffer.from([0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]));
    const soi = clean.subarray(0, 2);
    const dirty = Buffer.concat([soi, jfif, comment, iptc, mpf, adobe, clean.subarray(2), Buffer.from("SyntheticPhone trailer video")]);
    const out = await strip(dirty, 5);
    expect(out.equals(Buffer.concat([soi, jfif, adobe, clean.subarray(2)]))).toBe(true);
    // Turned: the minimal orientation EXIF goes right after the JFIF segment.
    // (A phone's EXIF block, GPS and all, as sharp's metadata gives a JPEG's APP1: with its `Exif\0\0` header.)
    const phoneExif = (await sharp(await (await withPhoneMetadata(6)).jpeg().toBuffer()).metadata()).exif!;
    expect(phoneExif.subarray(0, 6).toString("latin1")).toBe("Exif\0\0");
    const exif = segment(0xe1, phoneExif);
    const turned = await strip(Buffer.concat([soi, jfif, exif, clean.subarray(2)]), 3);
    expect(turned.subarray(0, 2 + jfif.length).equals(Buffer.concat([soi, jfif]))).toBe(true);
    expect(turned.subarray(2 + jfif.length, 2 + jfif.length + 4).toString("hex")).toBe("ffe10022");
    expect(orientationOf(turned.subarray(2 + jfif.length + 4, 2 + jfif.length + 4 + 32))).toBe(6);
    expect(turned.subarray(2 + jfif.length + 4 + 32).equals(clean.subarray(2))).toBe(true);
  });

  it("png: text, time, EXIF and private chunks go; colour and animation chunks stay; nothing after IEND", async () => {
    const clean = await (await picture()).png().toBuffer();
    const chunk = (type: string, data: Buffer) => {
      const b = Buffer.alloc(12 + data.length);
      b.writeUInt32BE(data.length, 0);
      b.write(type, 4, "latin1");
      data.copy(b, 8);
      return b; // (the CRC is not read)
    };
    const ihdrEnd = 8 + 12 + 13;
    const dirty = Buffer.concat([
      clean.subarray(0, ihdrEnd),
      chunk("tEXt", Buffer.from("Author\0SyntheticMaker")),
      chunk("tIME", Buffer.from([7, 234, 11, 1, 10, 0, 0])),
      chunk("prVt", Buffer.from("SyntheticCity")),
      chunk("gAMA", Buffer.from([0, 0, 0xb1, 0x8f])),
      clean.subarray(ihdrEnd),
      Buffer.from("SyntheticPhone"),
    ]);
    expect((await strip(dirty, 3)).equals(Buffer.concat([clean.subarray(0, ihdrEnd), chunk("gAMA", Buffer.from([0, 0, 0xb1, 0x8f])), clean.subarray(ihdrEnd)]))).toBe(true);
  });

  it("animated: a WebP keeps its frames, loop and timing; a GIF loses its comment and XMP and keeps its loop — byte for byte the clean file", async () => {
    const frame = (c: string) => sharp({ create: { width: 16, height: 12, channels: 3, background: c } }).png().toBuffer();
    const frames = [await frame("#ff0000"), await frame("#00ff00"), await frame("#0000ff")];
    const webp = await sharp(frames, { join: { animated: true } }).webp({ loop: 0, delay: [100, 200, 300], lossless: true }).withExif(EXIF).withXmp(XMP).toBuffer();
    const out = await strip(webp, 11);
    const [before, after] = [await sharp(webp).metadata(), await sharp(out).metadata()];
    expect([after.pages, after.loop, after.delay, after.exif, after.xmp]).toEqual([3, before.loop, before.delay, undefined, undefined]);
    expect((await pixels(out)).equals(await pixels(webp))).toBe(true);
    expect(out[20]! & 0x0c).toBe(0); // VP8X: neither EXIF nor XMP said to be there
    expect(out.readUInt32LE(4)).toBe(out.length - 8);

    const gif = await sharp(frames, { join: { animated: true } }).gif({ loop: 0, delay: [100, 100, 100] }).toBuffer();
    const table = (gif[10]! & 0x80) !== 0 ? 3 * 2 ** ((gif[10]! & 7) + 1) : 0;
    const at = 13 + table;
    const comment = Buffer.concat([Buffer.from([0x21, 0xfe, 14]), Buffer.from("SyntheticMaker"), Buffer.from([0])]);
    const xmp = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from("XMP DataXMP"), Buffer.from([13]), Buffer.from("SyntheticCity"), Buffer.from([0])]);
    const dirty = Buffer.concat([gif.subarray(0, at), comment, xmp, gif.subarray(at), Buffer.from("SyntheticPhone")]);
    expect((await strip(dirty, 4)).equals(gif)).toBe(true);
  });

  it("what it does not read is Unreadable (kept as sent): a cut-off picture, a file that only starts like one, any other file", async () => {
    const jpeg = await (await withPhoneMetadata(6)).jpeg().toBuffer();
    const png = await (await withPhoneMetadata(6)).png().toBuffer();
    for (const bad of [jpeg.subarray(0, jpeg.length - 40), png.subarray(0, png.length - 20), Buffer.from("GIF89a"), Buffer.from("%PDF-1.7 SyntheticMaker"), Buffer.alloc(0)]) {
      await expect(planStrip(Readable.from([bad]), bad.length)).rejects.toBeInstanceOf(Unreadable);
    }
  });

  // Content-sec review H4: the walk's cost is bounded — the bytes of a scan and a run of fill bytes are walked without a pause per byte,
  // and a JPEG with more segments than any picture has (`JPEG_MARKERS_MAX`) is not walked to its end: it is Unreadable, kept as sent.
  it("a crafted JPEG costs little: 32 MB of fill bytes and stuffed 0xFF in a scan is read in a moment; more segments than any picture has is Unreadable", async () => {
    const seg = (marker: number, body: Buffer = Buffer.alloc(0)) => {
      const head = Buffer.alloc(4);
      head.writeUInt16BE(0xff00 | marker, 0);
      head.writeUInt16BE(body.length + 2, 2);
      return Buffer.concat([head, body]);
    };
    const soi = Buffer.from([0xff, 0xd8]);
    const eoi = Buffer.from([0xff, 0xd9]);
    const sos = seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0]));
    const scan = Buffer.alloc(16 << 20);
    for (let i = 0; i < scan.length; i += 2) scan[i] = 0xff; // FF 00 FF 00 …, then FF D0 (a restart) every so often
    for (let i = 0; i < scan.length; i += 4096) scan[i + 1] = 0xd0;
    const fill = Buffer.alloc(16 << 20, 0xff);
    // The fill run before a marker (between segments), the stuffed bytes in the scan.
    const crafted = Buffer.concat([soi, seg(0xfe, Buffer.from("SyntheticMaker")), fill, sos, scan, eoi]);
    const started = Date.now();
    const plan = await planStrip(chunked(crafted, 64 << 10), crafted.length);
    const took = Date.now() - started;
    expect(plan!.pieces).toEqual([{ from: 0, to: 2 }, { from: 2 + 18, to: crafted.length }]);
    // (Walked an await per byte it took tens of seconds; walked by the buffer, well under a second. The bound leaves room for a busy machine.)
    expect(took).toBeLessThan(4000);
    // The same across chunk boundaries that fall inside a stuffed pair and a fill run.
    const small = Buffer.concat([soi, Buffer.alloc(5, 0xff), sos,Buffer.from([0x12, 0xff, 0x00, 0xff, 0xd3, 0x34, 0xff, 0xff, 0xff, 0x00, 0x56]), Buffer.alloc(9, 0xff), eoi, Buffer.from("SyntheticPhone")]);
    for (const n of [1, 2, 3, 5]) expect((await strip(small, n)).equals(small.subarray(0, small.length - 14))).toBe(true);

    const clean = await (await picture()).jpeg().toBuffer();
    const many = (n: number) => Buffer.concat([soi, ...Array.from({ length: n }, () => seg(0xfe)), clean.subarray(2)]);
    expect((await strip(many(1000), 4096)).equals(clean)).toBe(true);
    await expect(planStrip(chunked(many(70_000), 64 << 10), many(70_000).length)).rejects.toBeInstanceOf(Unreadable);
  });

  it("orientationOf reads both byte orders, with or without the Exif header, and nothing else", () => {
    const tiff = (le: boolean, o: number) => {
      const b = Buffer.alloc(26);
      b.write(le ? "II" : "MM", 0, "latin1");
      const u16 = (v: number, at: number) => (le ? b.writeUInt16LE(v, at) : b.writeUInt16BE(v, at));
      const u32 = (v: number, at: number) => (le ? b.writeUInt32LE(v, at) : b.writeUInt32BE(v, at));
      u16(42, 2), u32(8, 4), u16(1, 8), u16(0x0112, 10), u16(3, 12), u32(1, 14), u16(o, 18);
      return b;
    };
    expect(orientationOf(tiff(true, 6))).toBe(6);
    expect(orientationOf(tiff(false, 8))).toBe(8);
    expect(orientationOf(Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff(true, 3)]))).toBe(3);
    expect(orientationOf(tiff(true, 9))).toBeNull();
    expect(orientationOf(Buffer.from("garbage"))).toBeNull();
  });
});

describe("the upload", () => {
  let txn = 0;
  const upload = async (who: Actor, conv: string, data: Buffer, filename: string) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv}/attachments`,
      headers: { cookie: who.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
    });
    expect(res.statusCode).toBe(201);
    const stored = JSON.parse(res.body) as { id: string; size: number; inline: boolean };
    expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: stored.id, clientTxn: `s${++txn}` })).status).toBe(201);
    return stored;
  };
  const download = async (who: Actor, id: string) => (await app.inject({ method: "GET", url: `/api/attachments/${id}`, headers: { cookie: who.cookie } })).rawPayload;

  it("a photo sent in chat reaches every member without its GPS, make, model, time or XMP, upright as sent; its size is what is stored; nothing is left held", async () => {
    const [mia, ned] = [await signUp(app, "strip_mia"), await signUp(app, "strip_ned")];
    const g = await group(app, mia, "相册", [ned, await signUp(app, "strip_kai")]);
    const photo = await (await withPhoneMetadata(6)).jpeg({ quality: 92 }).toBuffer();
    const stored = await upload(mia, g, photo, "IMG_0001.jpg");
    expect(stored.inline).toBe(true);
    const got = await download(ned, stored.id);
    expect(got.length).toBe(stored.size);
    await expectClean(photo, got);
    // One blob: the stripped one (the one received is gone), none held.
    expect(readdirSync(blobDir).filter((f) => !f.endsWith(".part"))).toHaveLength(1);
    expect((await db.query("select key from pending_blobs")).rowCount).toBe(0);
    expect((await db.query<{ size: string }>("select size::text from attachments where id = $1", [stored.id])).rows[0]!.size).toBe(String(got.length));
  });

  it("a file that is not a picture shown in chat is the person's document: kept byte for byte, its metadata with it", async () => {
    const [mia, ned] = [await signUp(app, "strip_doc"), await signUp(app, "strip_doc2")];
    const g = await group(app, mia, "文件", [ned, await signUp(app, "strip_doc3")]);
    // A TIFF (a scan, a camera's raw-like file): the service never shows it inline, so it is a download, as sent.
    const tiff = await (await withPhoneMetadata(6)).tiff().toBuffer();
    const stored = await upload(mia, g, tiff, "scan.tif");
    expect(stored.inline).toBe(false);
    expect((await download(ned, stored.id)).equals(tiff)).toBe(true);
  });
});
